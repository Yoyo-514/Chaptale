import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import { openCreationStorage } from '@chaptale/storage';

import { TokenVault, type SafeStorageLike } from '../../../infra/security/token-vault';
import { readBackupReceipts } from '../../backup/scheduled';
import { CloudBackups, type DownloadOwner } from '../backups';
import { backupName, parseBackupName } from '../package-name';
import { createDropboxAdapter } from '../providers/dropbox/provider';
import { createOneDriveAdapter } from '../providers/onedrive/provider';
import { CloudSyncService } from '../service';
import { CloudSyncStore } from '../store';

const storage: SafeStorageLike = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
  decryptStringAsync: async encrypted => ({ result: encrypted.toString('utf8').replace(/^enc:/, '') })
};

let dir: string;
let source: CreationApplication;
let target: CreationApplication;
let store: CloudSyncStore;
/** 云端应用目录：文件名到内容；另放一份不是作品包的文件。 */
let remote: Map<string, ArrayBuffer>;
let oneDrivePackage: ArrayBuffer;
let onDropboxUpload: () => void;
let backups: CloudBackups;
let service: CloudSyncService;
const device = { name: 'DESKTOP-7F3K', installId: '1a2b3c4d-0000-4000-8000-000000000000' };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'chaptale-cloud-backups-'));
  source = new CreationApplication(await openCreationStorage({ rootDir: path.join(dir, '原库') }));
  target = new CreationApplication(await openCreationStorage({ rootDir: path.join(dir, '空库') }));
  store = new CloudSyncStore(new TokenVault(storage), path.join(dir, 'cloud-sync.json'));
  remote = new Map([['笔记.txt', new ArrayBuffer(1)]]);
  onDropboxUpload = () => {};
  const dropbox = createDropboxAdapter({
    fetch: async (url, init) => {
      const arg = () =>
        (JSON.parse((init!.headers as Record<string, string>)['dropbox-api-arg']!) as { path: string }).path;
      const file = (name: string) => ({ '.tag': 'file', id: `id:${name}`, name });
      if (String(url).endsWith('/token')) return Response.json({ access_token: 'short', expires_in: 3600 });
      if (String(url).endsWith('/upload')) {
        const name = arg().slice(1);
        remote.set(name, await new Response(init!.body).arrayBuffer());
        onDropboxUpload();
        return Response.json(file(name));
      }
      if (String(url).endsWith('/list_folder')) return Response.json({ entries: [...remote.keys()].map(file) });
      if (String(url).endsWith('/download')) return new Response(remote.get(arg().slice('id:'.length)));
      if (String(url).endsWith('/delete_v2')) {
        remote.delete((JSON.parse(String(init!.body)) as { path: string }).path.slice('id:'.length));
        return Response.json({});
      }
      throw new Error(`意外请求：${String(url)}`);
    }
  });
  const onedrive = createOneDriveAdapter({
    fetch: async (url, init) => {
      if (String(url).endsWith('/token')) return Response.json({ access_token: 'short', expires_in: 3600 });
      if (init?.method === 'PUT') {
        expect(String(url)).toContain('/special/approot:/');
        const name = decodeURIComponent(String(url).split('approot:/')[1]!.split(':/content')[0]!);
        oneDrivePackage = await new Response(init.body).arrayBuffer();
        return Response.json({ id: 'one-drive-backup', name: name.replace(/\.chaptale$/, ' 1.chaptale') });
      }
      throw new Error(`意外请求：${String(url)}`);
    }
  });
  service = new CloudSyncService({
    adapters: [dropbox, onedrive],
    store,
    readBackupReceipts: account => readBackupReceipts(path.join(dir, '原库'), account),
    openExternal: async () => {
      throw new Error('离线测试不打开浏览器');
    }
  });
  backups = new CloudBackups(
    service,
    (workId, file) => source.execute({ method: 'exportWorkPackage', input: { workId, path: file } }),
    async () => device
  );
});
afterEach(async () => {
  source.close();
  target.close();
  await rm(dir, { recursive: true, force: true });
});

function createWork() {
  const created = source.executeAuthor({
    method: 'createWork',
    input: { commandId: randomUUID(), title: '雨夜', kind: 'novel' }
  });
  if (!created.ok) throw new Error(created.error.message);
  return created.value;
}

it('备份文件名带作品、时间、来源和条目数，读回来得到同样的内容；别的命名认不出', () => {
  const work = { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', title: '雨/夜_?' };
  const at = new Date(2026, 0, 5, 9, 7);
  const name = backupName(work, at, 'auto', device, { manuscripts: 24, resources: 8, images: 3 });

  expect(name).toBe(
    '雨_夜___2026-01-05_0907_auto_DESKTOP-7F3K_1a2b3c4d_3f2504e0-4f89-41d3-9a0c-0305e82c3301_m24-r8-i3.chaptale'
  );
  const info = {
    workId: work.id,
    installIdPrefix: '1a2b3c4d',
    title: '雨_夜__',
    at: at.toISOString(),
    kind: 'auto',
    device: 'DESKTOP-7F3K',
    summary: { manuscripts: 24, resources: 8, images: 3 }
  };
  expect(parseBackupName(name)).toEqual(info);
  // 云端给重名文件加的编号不影响识别。
  expect(parseBackupName(name.replace('.chaptale', ' (1).chaptale'))).toEqual(info);
  expect(parseBackupName(name.replace('.chaptale', ' 1.chaptale'))).toEqual(info);
  expect(parseBackupName('雨夜_2026-01-05_0907_m24-r8-i3.chaptale')).toBeNull();
});

it('上传期间作品变化时，Dropbox 和 OneDrive 仍收到同一份作品包，下载后可以导入', async () => {
  const work = createWork();
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'test-account',
    displayName: '测试',
    credential: { refreshToken: 'offline' }
  });

  await store.saveAccount({
    provider: 'onedrive',
    accountId: 'test-account',
    displayName: '测试',
    credential: { refreshToken: 'offline' }
  });
  onDropboxUpload = () => {
    const changed = source.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '上传期间新增',
        format: 'txt',
        content: '上传期间保存了新的内容。'
      }
    });
    if (!changed.ok) throw new Error(changed.error.message);
  };

  const onUpload = vi.fn();
  const uploaded = await backups.backupWork({ workId: work.id, target: 'all' }, onUpload);
  if (!uploaded.ok) throw new Error(uploaded.message);
  expect(uploaded.uploads).toEqual([
    { provider: 'dropbox', result: { ok: true } },
    { provider: 'onedrive', result: { ok: true } }
  ]);

  expect(onUpload.mock.calls).toEqual([
    [{ provider: 'dropbox', current: 1, total: 2 }],
    [{ provider: 'onedrive', current: 2, total: 2 }]
  ]);

  const listing = await service.listBackups('dropbox');
  if (!listing.ok) throw new Error(listing.message);
  expect(listing.backups).toHaveLength(1);
  const [, uploadedName] = [...remote.keys()];
  expect(remote.size).toBe(2);
  expect(listing.backups[0]).toMatchObject({
    id: `id:${uploadedName}`,
    name: uploadedName,
    info: {
      workId: work.id,
      title: '雨夜',
      kind: 'manual',
      integrity: { missing: 0, damaged: 0 },
      device: 'DESKTOP-7F3K',
      summary: { manuscripts: 0, resources: 0, images: 0 }
    }
  });
  expect(Buffer.from(oneDrivePackage).equals(Buffer.from(remote.get(uploadedName!)!))).toBe(true);

  const first = await backups.downloadBackup({ provider: 'dropbox', fileId: listing.backups[0]!.id });
  if (!first.ok) throw new Error(first.message);
  try {
    const preview = await target.execute({ method: 'inspectWorkPackage', input: { path: first.path } });
    if (!preview.ok) throw new Error(preview.error.message);
    expect(
      await target.execute({
        method: 'importWorkPackage',
        input: { commandId: randomUUID(), path: first.path, source: preview.value.source, mode: 'add' }
      })
    ).toMatchObject({ ok: true, value: { work: { id: work.id, title: '雨夜' } } });

    await backups.discardDownload(first.path);
    expect(existsSync(path.dirname(first.path))).toBe(false);
  } finally {
    await rm(path.dirname(first.path), { recursive: true, force: true });
  }

  expect(await service.deleteBackup('dropbox', listing.backups[0]!.id)).toEqual({ ok: true });
  expect(await service.listBackups('dropbox')).toEqual({ ok: true, backups: [] });
  expect([...remote.keys()]).toEqual(['笔记.txt']);
});

it('名字不是应用写的作品包照常列出，只是没有来源；不是作品包的文件不列', async () => {
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'test-account',
    displayName: '测试',
    credential: { refreshToken: 'offline' }
  });
  remote.set('旧包.chaptale', new ArrayBuffer(1));
  remote.set('旧包.chaptale.summary.json', new ArrayBuffer(1));

  expect(await service.listBackups('dropbox')).toEqual({
    ok: true,
    backups: [{ id: 'id:旧包.chaptale', name: '旧包.chaptale' }]
  });
  expect(await service.deleteBackup('dropbox', 'id:旧包.chaptale')).toEqual({ ok: true });
  expect(remote.has('旧包.chaptale.summary.json')).toBe(true);
});

it('手动云端上传跳过未关联文件，回报未带入的内容及实际包完整性', async () => {
  const work = createWork();
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'writer',
    displayName: '作者',
    credential: { refreshToken: 'offline' }
  });
  const photo = path.join(dir, '地图.png');
  await writeFile(photo, '地图');
  const added = await source.execute({
    method: 'addFiles',
    input: { workId: work.id, commandId: randomUUID(), parentId: null, paths: [photo] }
  });
  if (!added.ok) throw new Error(added.error.message);
  const files = path.join(dir, '原库', 'works', work.id, 'files');
  await rm(path.join(files, added.value.entries[0]!.id, '地图.png'));
  await writeFile(path.join(files, '未关联.png'), '草图');
  const result = await backups.backupWork({ workId: work.id, target: 'dropbox' }, () => {});
  expect(result).toMatchObject({
    ok: true,
    skipped: 1,
    inventory: { missing: [{ name: '地图.png' }], unlinked: [], damaged: [] }
  });
  const listing = await service.listBackups('dropbox');
  expect(listing.ok && listing.backups[0]!.info).toMatchObject({
    kind: 'manual',
    integrity: { missing: 1, damaged: 0 }
  });
  const download = await backups.downloadBackup({
    provider: 'dropbox',
    fileId: listing.ok ? listing.backups[0]!.id : ''
  });
  if (!download.ok) throw new Error(download.message);
  const preview = await target.execute({ method: 'inspectWorkPackage', input: { path: download.path } });
  expect(preview).toMatchObject({ ok: true, value: { inventory: { missing: [{ name: '地图.png' }], unlinked: [] } } });
  await backups.discardDownload(download.path);
});

it('选择 Dropbox 时只上传到 Dropbox，OneDrive 也已连接', async () => {
  const work = createWork();
  for (const provider of ['dropbox', 'onedrive'] as const) {
    await store.saveAccount({
      provider,
      accountId: 'test-account',
      displayName: '测试',
      credential: { refreshToken: 'offline' }
    });
  }

  const result = await backups.backupWork({ workId: work.id, target: 'dropbox' }, () => {});
  expect(result).toEqual({
    ok: true,
    inventory: { missing: [], unlinked: [], damaged: [] },
    skipped: 0,
    uploads: [{ provider: 'dropbox', result: { ok: true } }]
  });
});

it('没有登录或作品导出失败时报告原因，云端不多出文件', async () => {
  const work = createWork();
  expect(await backups.backupWork({ workId: work.id, target: 'all' }, () => {})).toMatchObject({
    ok: false,
    code: 'not-signed-in'
  });
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'test-account',
    displayName: '测试',
    credential: { refreshToken: 'offline' }
  });
  expect(await backups.backupWork({ workId: randomUUID(), target: 'all' }, () => {})).toMatchObject({
    ok: false,
    code: 'failed'
  });
  expect([...remote.keys()]).toEqual(['笔记.txt']);
});

it('手动备份导出期间切换同一服务商账号时，不上传到新账号并报告账号已变更', async () => {
  const work = createWork();
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'account-a',
    displayName: '账号 A',
    credential: { refreshToken: 'token-a' }
  });

  let releaseExport!: () => void;
  const exportStarted = new Promise<void>(resolve => {
    releaseExport = resolve;
  });
  let continueExport!: () => void;
  const pausedExport = new Promise<void>(resolve => {
    continueExport = resolve;
  });
  const pausedBackups = new CloudBackups(
    service,
    async (workId, file) => {
      releaseExport();
      await pausedExport;
      return source.execute({ method: 'exportWorkPackage', input: { workId, path: file } });
    },
    async () => device
  );

  const running = pausedBackups.backupWork({ workId: work.id, target: 'dropbox' }, () => {});
  await exportStarted;
  // 导出尚未完成时切换 Dropbox 到账号 B。
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'account-b',
    displayName: '账号 B',
    credential: { refreshToken: 'token-b' }
  });
  continueExport();

  const result = await running;
  expect(result).toEqual({
    ok: true,
    inventory: { missing: [], unlinked: [], damaged: [] },
    skipped: 0,
    uploads: [
      {
        provider: 'dropbox',
        result: {
          ok: false,
          code: 'not-signed-in',
          message: expect.stringContaining('账号已变更')
        }
      }
    ]
  });
  // 账号 B 不应收到任何上传。
  expect([...remote.keys()]).toEqual(['笔记.txt']);
});

it('单个账号本机凭据解密失败不影响其他账号手动备份（首位与末位均隔离）', async () => {
  const work = createWork();
  for (const brokenProvider of ['dropbox', 'onedrive'] as const) {
    const uploadedProviders: string[] = [];
    const flakyStorage: SafeStorageLike = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
      decryptStringAsync: async encrypted => {
        const plain = encrypted.toString('utf8').replace(/^enc:/, '');
        if (plain.includes(`bad-${brokenProvider}`)) throw new Error('钥匙串解密失败');
        return { result: plain };
      }
    };
    const localStore = new CloudSyncStore(
      new TokenVault(flakyStorage),
      path.join(dir, `cloud-sync-${brokenProvider}.json`)
    );
    const dropbox = createDropboxAdapter({
      fetch: async (url, init) => {
        if (String(url).endsWith('/token')) return Response.json({ access_token: 'short', expires_in: 3600 });
        if (String(url).endsWith('/upload')) {
          uploadedProviders.push('dropbox');
          const name = (
            JSON.parse((init!.headers as Record<string, string>)['dropbox-api-arg']!) as { path: string }
          ).path.slice(1);
          return Response.json({ id: 'id:dropbox-1', name });
        }
        throw new Error(`意外请求：${String(url)}`);
      }
    });
    const onedrive = createOneDriveAdapter({
      fetch: async (url, init) => {
        if (String(url).endsWith('/token')) return Response.json({ access_token: 'short', expires_in: 3600 });
        if (init?.method === 'PUT') {
          uploadedProviders.push('onedrive');
          return Response.json({ id: 'od-1', name: 'backup.chaptale' });
        }
        throw new Error(`意外请求：${String(url)}`);
      }
    });
    const localService = new CloudSyncService({
      adapters: [dropbox, onedrive],
      store: localStore,
      readBackupReceipts: account => readBackupReceipts(path.join(dir, '原库'), account),
      openExternal: async () => {
        throw new Error('离线测试不打开浏览器');
      }
    });
    await localStore.saveAccount({
      provider: 'dropbox',
      accountId: 'acc-db',
      displayName: 'DB',
      credential: { refreshToken: brokenProvider === 'dropbox' ? 'bad-dropbox' : 'good-dropbox' }
    });
    await localStore.saveAccount({
      provider: 'onedrive',
      accountId: 'acc-od',
      displayName: 'OD',
      credential: { refreshToken: brokenProvider === 'onedrive' ? 'bad-onedrive' : 'good-onedrive' }
    });
    const localBackups = new CloudBackups(
      localService,
      (workId, file) => source.execute({ method: 'exportWorkPackage', input: { workId, path: file } }),
      async () => device
    );

    const result = await localBackups.backupWork({ workId: work.id, target: 'all' }, () => {});
    if (!result.ok) throw new Error(result.message);
    const healthyProvider = brokenProvider === 'dropbox' ? 'onedrive' : 'dropbox';
    expect(uploadedProviders).toEqual([healthyProvider]);
    expect(result.uploads).toEqual(
      expect.arrayContaining([
        {
          provider: brokenProvider,
          result: { ok: false, code: 'failed', message: expect.stringContaining('钥匙串解密失败') }
        },
        { provider: healthyProvider, result: { ok: true } }
      ])
    );
  }
});

it('云恢复临时包在页面销毁时自动回收，关窗后才完成的下载不留文件，清理遇占用后可重试', async () => {
  await store.saveAccount({
    provider: 'dropbox',
    accountId: 'test-account',
    displayName: '测试',
    credential: { refreshToken: 'offline' }
  });
  remote.set('pkg.chaptale', new Uint8Array([1, 2, 3, 4]).buffer);

  const createOwner = () => {
    let destroyed = false;
    const listeners = new Set<() => void>();
    const owner: DownloadOwner = {
      isDestroyed: () => destroyed,
      onDispose: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    return {
      owner,
      dispose() {
        destroyed = true;
        for (const listener of Array.from(listeners)) listener();
      }
    };
  };

  // 1. 下载完成后页面关闭：自动清理临时目录。
  const firstOwner = createOwner();
  const downloaded = await backups.downloadBackup({ provider: 'dropbox', fileId: 'id:pkg.chaptale' }, firstOwner.owner);
  if (!downloaded.ok) throw new Error(downloaded.message);
  expect(existsSync(downloaded.path)).toBe(true);
  firstOwner.dispose();
  await vi.waitFor(() => expect(existsSync(path.dirname(downloaded.path))).toBe(false));

  // 2. 页面关闭后下载才完成：返回取消，不落盘残留。
  let releaseDownload!: () => void;
  const downloadWaiting = new Promise<void>(resolve => {
    releaseDownload = resolve;
  });
  const delayedService = Object.create(service) as CloudSyncService;
  delayedService.downloadBackup = async (provider, fileId) => {
    await downloadWaiting;
    return service.downloadBackup(provider, fileId);
  };
  const delayedBackups = new CloudBackups(
    delayedService,
    (workId, file) => source.execute({ method: 'exportWorkPackage', input: { workId, path: file } }),
    async () => device
  );
  const secondOwner = createOwner();
  const pending = delayedBackups.downloadBackup({ provider: 'dropbox', fileId: 'id:pkg.chaptale' }, secondOwner.owner);
  secondOwner.dispose();
  releaseDownload();
  expect(await pending).toMatchObject({ ok: false, code: 'canceled' });

  // 3. 删除时首次被占用失败，不提前注销登记，解除占用后仍可重试删除。
  let failOnce = true;
  const retryBackups = new CloudBackups(
    service,
    (workId, file) => source.execute({ method: 'exportWorkPackage', input: { workId, path: file } }),
    async () => device,
    async targetDir => {
      if (failOnce) {
        failOnce = false;
        throw new Error('EBUSY: resource busy');
      }
      await rm(targetDir, { recursive: true, force: true });
    }
  );
  const retryDownload = await retryBackups.downloadBackup({ provider: 'dropbox', fileId: 'id:pkg.chaptale' });
  if (!retryDownload.ok) throw new Error(retryDownload.message);
  await expect(retryBackups.discardDownload(retryDownload.path)).rejects.toThrow('EBUSY');
  expect(existsSync(retryDownload.path)).toBe(true);
  await retryBackups.discardDownload(retryDownload.path);
  expect(existsSync(path.dirname(retryDownload.path))).toBe(false);
});

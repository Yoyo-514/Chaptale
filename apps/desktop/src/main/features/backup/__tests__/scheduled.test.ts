import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationClient, CreationResult } from '@chaptale/creation/contracts';
import { openCreationStorage } from '@chaptale/storage';

import type { ScheduledBackupFailure } from '../../../../bridge/scheduled-backup';
import { SettingsService } from '../../../core/settings/service';
import { TokenVault, type SafeStorageLike } from '../../../infra/security/token-vault';
import { backupName } from '../../cloud-sync/package-name';
import { createDropboxAdapter } from '../../cloud-sync/providers/dropbox/provider';
import { CloudSyncService } from '../../cloud-sync/service';
import { CloudSyncStore } from '../../cloud-sync/store';
import { readBackupReceipts, ScheduledWorkBackups } from '../scheduled';

const device = { name: 'TEST-DESKTOP', installId: '1234cafe-f684-4c64-a037-4c27037a4b34' };
let root: string;
let dataDir: string;
let backupDir: string;
let app: CreationApplication;
let settings: SettingsService;
let scheduled: ScheduledWorkBackups;
let failures: ScheduledBackupFailure[];
let notices: ScheduledBackupFailure[];
let store: CloudSyncStore;
let cloud: CloudSyncService;
let remote: Map<string, Set<string>>;
let remoteMetadata: Map<string, { id?: string; server_modified?: string }>;
let uploadUnavailable: boolean;
let deleteUnavailable: boolean;
let rejectedName: string | undefined;
let attempts: string[];
let holdUpload: ((signal: AbortSignal) => Promise<Response>) | undefined;

const storage: SafeStorageLike = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from(text),
  decryptStringAsync: async bytes => ({ result: bytes.toString() })
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-scheduled-test-'));
  dataDir = join(root, 'data');
  backupDir = join(root, 'backups');
  await mkdir(backupDir);
  app = new CreationApplication(await openCreationStorage({ rootDir: dataDir }));
  settings = new SettingsService({ rootDir: join(root, 'app') });
  await settings.setScheduledBackup({ enabled: true, directory: backupDir, intervalMinutes: 30 });
  failures = [];
  notices = [];
  remote = new Map();
  remoteMetadata = new Map();
  uploadUnavailable = false;
  deleteUnavailable = false;
  rejectedName = undefined;
  attempts = [];
  holdUpload = undefined;
  store = new CloudSyncStore(new TokenVault(storage), join(root, 'app', 'accounts.json'));
  const dropbox = createDropboxAdapter({
    fetch: async (url, init) => {
      if (String(url).endsWith('/token')) {
        return Response.json({ access_token: new URLSearchParams(String(init?.body)).get('refresh_token') });
      }
      const headers = new Headers(init?.headers);
      const packages = remote.get(headers.get('authorization')!.slice('Bearer '.length))!;
      const file = (name: string) => ({ '.tag': 'file', name, id: `id:${name}`, ...remoteMetadata.get(name) });
      if (String(url).endsWith('/list_folder')) return Response.json({ entries: [...packages].map(file) });
      if (String(url).endsWith('/upload')) {
        const name = (JSON.parse(headers.get('dropbox-api-arg')!) as { path: string }).path.slice(1);
        attempts.push(name);
        if (holdUpload) return holdUpload(init!.signal!);
        if (uploadUnavailable) return new Response('暂时不可用', { status: 503 });
        if (name === rejectedName) return new Response('本次上传失败', { status: 503 });
        const stored = packages.has(name) ? name.replace(/\.chaptale$/, ' (1).chaptale') : name;
        packages.add(stored);
        return Response.json(file(stored));
      }
      if (String(url).endsWith('/delete_v2')) {
        if (deleteUnavailable) return new Response('暂时不能删除', { status: 503 });
        const { path } = JSON.parse(String(init?.body)) as { path: string };
        const target = [...packages].find(name => file(name).id === path);
        if (!target) return new Response('文件不存在', { status: 409 });
        packages.delete(target);
        return Response.json({});
      }
      throw new Error(`意外请求：${String(url)}`);
    }
  });
  cloud = new CloudSyncService({
    adapters: [dropbox],
    store,
    readBackupReceipts: account => readBackupReceipts(dataDir, account),
    openExternal: async () => {
      throw new Error('离线测试不打开浏览器');
    }
  });
  scheduled = createScheduled();
});
afterEach(async () => {
  app.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function createScheduled(options?: {
  creation?: Pick<CreationClient, 'request'>;
  removeFile?: (path: string) => Promise<void>;
}) {
  return new ScheduledWorkBackups({
    creation: options?.creation ?? { request: (method, input) => app.execute({ method, input }) },
    settings,
    dataDirectory: async () => dataDir,
    cloud,
    device: async () => device,
    onChange: () => {},
    onFailure: failure => failures.push(failure),
    onNotice: notice => notices.push(notice),
    removeFile: options?.removeFile
  });
}
async function signIn(accountId: string) {
  const packages = remote.get(accountId) ?? new Set<string>();
  remote.set(accountId, packages);
  await store.saveAccount({
    provider: 'dropbox',
    accountId,
    displayName: '作者',
    credential: { refreshToken: accountId }
  });
  return packages;
}

function value<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}
function workWithChapter(title = '雨夜') {
  const work = value(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title, kind: 'novel' } })
  );
  const chapter = value(
    app.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '第一章',
        format: 'txt',
        content: '夜里下着雨。'
      }
    })
  );
  return { work, chapter };
}

const names = () => readdir(backupDir);

async function importBackup(path: string, mode: 'copy' | 'overwrite') {
  const { source } = value(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  return value(
    await app.execute({ method: 'importWorkPackage', input: { commandId: randomUUID(), path, source, mode } })
  );
}

async function withPhoto() {
  const { work } = workWithChapter();
  const path = join(root, '地图.png');
  await writeFile(path, '图');
  const result = value(
    await app.execute({
      method: 'addFiles',
      input: { commandId: randomUUID(), workId: work.id, parentId: null, paths: [path] }
    })
  );
  return { work, photo: join(dataDir, 'works', work.id, 'files', result.entries[0]!.id, '地图.png') };
}
function revise(workId: string, writingGuidelines: string) {
  value(
    app.executeAuthor({
      method: 'writeWritingGuidelines',
      input: { commandId: randomUUID(), workId, writingGuidelines }
    })
  );
}

it('只改未关联资料和会话残留时不再生成包，已登记文件删掉和补回都要备份', async () => {
  const { work, photo } = await withPhoto();
  await scheduled.runOnce({ upload: false });
  const extra = join(dataDir, 'works', work.id, 'files', 'extra');
  const leftover = join(dataDir, 'sessions', work.id, 'attachments', 'unused', 'img');
  for (const dir of [extra, leftover]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '草图.png'), 'x');
    expect((await scheduled.runOnce({ upload: false })).saved).toBe(0);
  }
  await rm(photo);
  const partial = await scheduled.runOnce({ upload: false });
  expect(partial).toMatchObject({
    saved: 1,
    failures: [],
    notices: [{ message: expect.stringContaining('地图.png') }]
  });
  expect((await createScheduled().runOnce({ upload: false })).saved).toBe(0);
  await writeFile(photo, '新图');
  await utimes(photo, new Date(2020, 0, 1), new Date(2020, 0, 1));
  expect((await scheduled.runOnce({ upload: false })).saved).toBe(1);
  expect(await names()).toHaveLength(3);
});

it('连续十一份不完整包仍能恢复上一份完整包，补齐文件后解除旧保护且只提醒一次', async () => {
  const { work, photo } = await withPhoto();
  await scheduled.runOnce({ upload: false });
  const [original] = await names();
  await rm(photo);
  for (let i = 0; i < 11; i++) {
    revise(work.id, '第' + i + '次');
    expect((await scheduled.runOnce({ upload: false })).saved).toBe(1);
  }
  const kept = await names();
  expect(kept).toContain(original);
  expect(kept).toHaveLength(11);
  const status = await createScheduled().getState();
  expect(status).toMatchObject({ notices: [{ message: expect.stringContaining('地图.png') }] });
  expect(failures).toEqual([]);
  expect(notices).toHaveLength(1);
  const restored = await importBackup(join(backupDir, original!), 'copy');
  expect(value(await app.execute({ method: 'inspectWorkFiles', input: { workId: restored.work.id } })).missing).toEqual(
    []
  );
  await writeFile(photo, '图');
  await scheduled.runOnce({ upload: false });
  expect((await names()).filter(name => name.includes(work.id))).toHaveLength(10);
  expect(await names()).not.toContain(original);
  expect((await scheduled.getState()).notices).toEqual([]);
  expect(notices).toHaveLength(2);
  expect(notices[1]!.title).toContain('已恢复完整备份');
}, 20000);

it('尚无完整包时只额外保护最新未知旧包，已确认完整后释放', async () => {
  const { work, photo } = await withPhoto();
  const old = [];
  for (const day of [1, 2]) {
    const date = new Date(2020, 0, day);
    const name = backupName(work, date, 'auto', device, { manuscripts: 1, resources: 1, images: 1 });
    await writeFile(join(backupDir, name), '旧包');
    await utimes(join(backupDir, name), date, date);
    old.push(name);
  }
  await rm(photo);
  for (let i = 0; i < 10; i++) {
    revise(work.id, '新' + i);
    await scheduled.runOnce({ upload: false });
  }
  expect(await names()).toContain(old[1]);
  expect(await names()).not.toContain(old[0]);
  await writeFile(photo, '图');
  await scheduled.runOnce({ upload: false });
  expect(await names()).toHaveLength(10);
  expect(await names()).not.toContain(old[1]);
}, 20000);

it('首次为库里各部作品生成包，未改动时跳过；删掉一篇文稿只给这部作品新增一份', async () => {
  const { work, chapter } = workWithChapter();
  const second = workWithChapter('灯塔').work;

  await scheduled.runOnce({ upload: false });
  const initial = await names();
  expect(initial).toHaveLength(2);
  expect(initial).toEqual(
    expect.arrayContaining([expect.stringContaining(second.id), expect.stringContaining(work.id)])
  );
  expect((await scheduled.getState()).lastBackupAt).toEqual(expect.any(Number));
  await scheduled.runOnce({ upload: false });
  expect(await names()).toEqual(initial);

  value(
    app.executeAuthor({
      method: 'trashEntries',
      input: { commandId: randomUUID(), workId: work.id, entryIds: [chapter.id] }
    })
  );
  // 让数据库写入时间明确晚于原包，避免依赖文件系统的计时精度。
  const oldName = initial.find(name => name.includes(work.id))!;
  const deletionAt = new Date((await stat(join(backupDir, oldName))).mtimeMs + 1_000);
  await utimes(join(dataDir, 'works', work.id, 'work.sqlite'), deletionAt, deletionAt);
  await scheduled.runOnce({ upload: false });

  const added = (await names()).filter(name => !initial.includes(name));
  expect(added).toHaveLength(1);
  expect(added[0]).toContain(work.id);
  const restored = await importBackup(join(backupDir, added[0]!), 'copy');
  expect(value(app.executeAuthor({ method: 'listEntries', input: { workId: restored.work.id } }))).toEqual([]);
  expect(failures).toEqual([]);
});

it('恢复导入前的快照后，立即备份包含找回的章节；重试恢复和无改动的下一轮不重复备份', async () => {
  const { work } = workWithChapter();
  const workId = work.id;
  const path = join(root, '只有第一章.chaptale');
  value(await app.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  const second = value(
    app.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '第二章',
        format: 'txt',
        content: '雨停后，渡船靠岸。'
      }
    })
  );
  await importBackup(path, 'overwrite');
  expect(value(app.executeAuthor({ method: 'listEntries', input: { workId } }))).toMatchObject([{ title: '第一章' }]);
  expect(await scheduled.runOnce({ upload: false })).toEqual({ saved: 1, failures: [] });
  const before = await names();

  const input = { workId, commandId: randomUUID() };
  const restored = value(await app.execute({ method: 'restoreWorkSnapshot', input }));
  expect(await scheduled.runOnce({ manual: true, upload: false })).toEqual({ saved: 1, failures: [] });
  const added = (await names()).filter(name => !before.includes(name));
  expect(added).toHaveLength(1);
  expect(value(await app.execute({ method: 'restoreWorkSnapshot', input })).work).toEqual(restored.work);
  expect(await scheduled.runOnce({ upload: false })).toEqual({ saved: 0, failures: [] });

  const copy = await importBackup(join(backupDir, added[0]!), 'copy');
  expect(value(app.executeAuthor({ method: 'listEntries', input: { workId: copy.work.id } }))).toMatchObject([
    { title: '第一章' },
    { title: '第二章' }
  ]);
  const document = value(
    app.executeAuthor({ method: 'readDocument', input: { workId: copy.work.id, documentId: second.id } })
  );
  expect(document.content).toBe('雨停后，渡船靠岸。');
});

it('缺库和损坏作品逐部报告、暂停轮换，健康作品照常备份和上传，找回后清除对应故障', async () => {
  const missing = workWithChapter('缺库').work;
  const broken = workWithChapter('损坏').work;
  const good = workWithChapter('正常').work;
  const database = (id: string) => join(dataDir, 'works', id, 'work.sqlite');
  const original = database(missing.id);
  await rename(original, `${original}.original`);
  await rename(database(broken.id), `${database(broken.id)}.original`);
  await writeFile(database(broken.id), '已损坏');
  const summary = { manuscripts: 1, resources: 0, images: 0 };
  const previous = Array.from({ length: 11 }, (_, i) =>
    backupName(missing, new Date(2020, 2, i + 1), 'auto', device, summary)
  );
  for (const name of previous) await writeFile(join(backupDir, name), '历史备份');
  const uploaded = await signIn('writer');
  const first = await scheduled.runOnce({ upload: true });
  expect(first.saved).toBe(1);
  expect(first.failures).toHaveLength(2);
  expect(first.failures.map(f => f.message)).toEqual(
    expect.arrayContaining([expect.stringContaining('《缺库》'), expect.stringContaining('《损坏》')])
  );
  expect(await names()).toEqual(expect.arrayContaining(previous));
  expect([...uploaded]).toEqual([expect.stringContaining(good.id)]);
  expect(failures).toHaveLength(2);
  expect(await scheduled.runOnce({ upload: true, manual: true })).toEqual({ saved: 0, failures: first.failures });
  expect(failures).toHaveLength(2);
  await rename(`${original}.original`, original);
  const recovering = await scheduled.runOnce({ upload: false });
  expect(recovering.failures).toEqual([expect.objectContaining({ message: expect.stringContaining('《损坏》') })]);
  await rename(`${database(broken.id)}.original`, database(broken.id));
  expect(await scheduled.runOnce({ upload: false })).toEqual({ saved: 1, failures: [] });
  expect(failures).toHaveLength(2);
});

it('列出备份来源后作品库才丢失，跳过这部作品的导出和旧包轮换，恢复后重试', async () => {
  const first = workWithChapter('渡口').work;
  const second = workWithChapter('灯塔').work;
  const db = join(dataDir, 'works', first.id, 'work.sqlite');
  const previous = backupName(first, new Date(2020, 2, 1), 'auto', device, { manuscripts: 1, resources: 0, images: 0 });
  const file = join(backupDir, previous);
  await writeFile(file, '旧包');
  await utimes(file, new Date(2020, 2, 1), new Date(2020, 2, 1));
  const uploaded = await signIn('writer');
  let moved = false;
  const instance = createScheduled({
    creation: {
      request: async (method, input) => {
        const result = await app.execute({ method, input });
        if (method === 'listWorkBackupSources' && !moved) {
          await rename(db, `${db}.original`);
          moved = true;
        }
        return result;
      }
    }
  });
  const report = await instance.runOnce({ upload: true });
  expect(report.saved).toBe(1);
  expect(report.failures).toEqual([expect.objectContaining({ message: expect.stringContaining('《渡口》') })]);
  expect([...uploaded]).toEqual([expect.stringContaining(second.id)]);
  expect(await names()).toContain(previous);
  await rename(`${db}.original`, db);
  expect(await instance.runOnce({ upload: false })).toEqual({ saved: 1, failures: [] });
});

it('云端连续失败只提示一次，本机照常保存；网络恢复只补传最新一份', async () => {
  const { work } = workWithChapter();
  const packages = await signIn('writer');
  uploadUnavailable = true;
  await scheduled.runOnce({ upload: true });
  const [first] = await names();
  expect(first).toBeDefined();
  expect(packages.size).toBe(0);
  expect(failures).toEqual([{ title: 'Dropbox 定时备份失败', message: expect.stringContaining('503') }]);
  expect((await scheduled.getState()).failures).toEqual(failures);

  const archived = join(backupDir, first!);
  const before = new Date('2020-03-01T09:00:00Z');
  await utimes(archived, before, before);
  value(
    app.executeAuthor({
      method: 'writeWritingGuidelines',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        writingGuidelines: '用限知视角写这一章。'
      }
    })
  );
  await scheduled.runOnce({ upload: true });
  const local = await names();
  const latest = local.find(name => name !== first)!;
  expect(local).toHaveLength(2);
  expect(packages.size).toBe(0);
  expect(failures).toHaveLength(1);

  uploadUnavailable = false;
  await scheduled.runOnce({ upload: true });
  expect(await names()).toEqual(local);
  expect([...packages]).toEqual([latest]);
  expect(failures).toHaveLength(1);
  expect((await scheduled.getState()).failures).toEqual([]);
});

it('同一账号重登保留已经上传的记录，新账号才接到最新备份', async () => {
  workWithChapter();
  const packages = await signIn('writer');
  await scheduled.runOnce({ upload: true });
  const [name] = await names();
  expect([...packages]).toEqual([name]);
  packages.delete(name!);
  await cloud.signOut('dropbox');
  await signIn('writer');

  const reopened = createScheduled();
  await reopened.runOnce({ upload: true });
  expect(packages.size).toBe(0);
  await cloud.signOut('dropbox');
  const other = await signIn('second-writer');
  await reopened.runOnce({ upload: true });
  expect([...other]).toEqual([name]);
});

it.each(['完整包', '最新包'])(
  '离线期间有完整和不完整备份，老账户补传两份，只重试失败的%s；新账户仅接收最新包',
  async failed => {
    const { work, photo } = await withPhoto();
    const writer = await signIn('writer');
    await scheduled.runOnce({ upload: true });
    const [original] = [...writer];
    await cloud.signOut('dropbox');
    revise(work.id, '补回前一次修改');
    await scheduled.runOnce({ upload: true });
    const complete = (await names()).find(name => name !== original)!;
    await rm(photo);
    await scheduled.runOnce({ upload: true });
    const partial = (await names()).find(name => name !== original && name !== complete)!;
    const second = await signIn('new');
    await scheduled.runOnce({ upload: true });
    await createScheduled().runOnce({ upload: true });
    expect([...second]).toEqual([partial]);
    await cloud.signOut('dropbox');
    await signIn('writer');
    attempts = [];
    rejectedName = failed === '完整包' ? complete : partial;
    const first = await scheduled.runOnce({ upload: true });
    expect(attempts.sort()).toEqual([complete, partial].sort());
    expect(first.failures).toEqual([expect.objectContaining({ message: expect.stringContaining('503') })]);
    expect([...writer].sort()).toEqual([original, failed === '完整包' ? partial : complete].sort());
    const retry = rejectedName;
    attempts = [];
    rejectedName = undefined;
    const resumed = createScheduled();
    expect((await resumed.runOnce({ upload: true })).failures).toEqual([]);
    await resumed.runOnce({ upload: true });
    expect(attempts).toEqual([retry]);
    expect([...writer].sort()).toEqual([original, complete, partial].sort());
    expect([...second]).toEqual([partial]);
  }
);

function beforeClockRollback(work: { id: string; title: string }) {
  const summary = { manuscripts: 1, resources: 0, images: 0 };
  const complete = { missing: 0, damaged: 0 };
  return Array.from({ length: 10 }, (_, i) =>
    backupName(work, new Date(2099, 0, 1, 12, i), 'auto', device, summary, complete)
  );
}

it('电脑时间回拨后按网盘写入时刻轮换，恢复列表保护同一份最新完整包', async () => {
  const { work } = workWithChapter();
  const writer = await signIn('writer');
  await scheduled.runOnce({ upload: false });
  const latest = (await names())[0]!;
  const previous = beforeClockRollback(work).reverse();
  for (const [i, name] of previous.entries()) {
    writer.add(name);
    remoteMetadata.set(name, { server_modified: i === 0 ? '2026-03-01T12:00:00+08:00' : `2026-03-01T04:0${i}:00Z` });
  }
  remoteMetadata.set(latest, { server_modified: '2026-03-01T04:10:00Z' });

  expect((await scheduled.runOnce({ upload: true })).failures).toEqual([]);
  expect(writer).toEqual(new Set([...previous.slice(1), latest]));
  const listing = await cloud.listBackups('dropbox');
  expect(listing.ok && listing.backups.filter(item => item.protected).map(item => item.name)).toEqual([latest]);
  await createScheduled().runOnce({ upload: true });
  expect(attempts).toEqual([latest]);
});

it('回拨后重启不把时间较大的旧包当成最新包，继续改稿仍会备份', async () => {
  const { work } = workWithChapter();
  await signIn('writer');
  await scheduled.runOnce({ upload: true });
  const first = (await names())[0]!;
  revise(work.id, '回拨后的版本');
  await scheduled.runOnce({ upload: true });
  const second = (await names()).find(name => name !== first)!;
  // 模拟回拨前写出的老包：文件时间比新包晚，最近一次落盘的包仍是第二份。
  const future = new Date(2099, 0, 1);
  await utimes(join(backupDir, first), future, future);

  const reopened = createScheduled();
  expect(await reopened.runOnce({ upload: true })).toEqual({ saved: 0, failures: [] });
  expect(attempts).toEqual([first, second]);
  revise(work.id, '回拨后再修改');
  expect(await reopened.runOnce({ upload: true })).toEqual({ saved: 1, failures: [] });
  expect(new Set(attempts).size).toBe(3);
});

it.each(['连接中断', '未返回文件标识'])('网盘已写入但%s，不凭同名跳过，重传被改名后不再重复上传', async reason => {
  workWithChapter();
  const writer = await signIn('writer');
  await scheduled.runOnce({ upload: false });
  const local = (await names())[0]!;
  holdUpload = async () => {
    writer.add(local);
    if (reason === '连接中断') throw new Error('上传后连接中断');
    return Response.json({ name: local });
  };
  expect((await scheduled.runOnce({ upload: true })).failures).toEqual([
    expect.objectContaining({ message: expect.stringContaining(reason) })
  ]);
  holdUpload = undefined;
  expect((await createScheduled().runOnce({ upload: true })).failures).toEqual([]);
  expect(writer).toEqual(new Set([local, local.replace(/\.chaptale$/, ' (1).chaptale')]));
  await createScheduled().runOnce({ upload: true });
  expect(attempts).toEqual([local, local]);
});

it('网盘未给写入时间时，重启补清理仍给已确认的新包留一个名额，不重复上传', async () => {
  const { work } = workWithChapter();
  const writer = await signIn('writer');
  const previous = beforeClockRollback(work);
  for (const name of previous) writer.add(name);
  await scheduled.runOnce({ upload: false });
  const latest = (await names())[0]!;
  remoteMetadata.set(latest, { id: 'id:latest' });
  deleteUnavailable = true;
  const first = await scheduled.runOnce({ upload: true });
  expect(first.failures).toEqual([expect.objectContaining({ message: expect.stringContaining('503') })]);
  expect(writer.delete(latest)).toBe(true);
  const renamed = latest.replace(/\.chaptale$/, ' (1).chaptale');
  writer.add(renamed);
  remoteMetadata.set(renamed, { id: 'id:latest' });
  deleteUnavailable = false;
  const reopened = createScheduled();
  expect((await reopened.runOnce({ upload: true })).failures).toEqual([]);
  expect(writer).toEqual(new Set([...previous.slice(1), renamed]));
  const listing = await cloud.listBackups('dropbox');
  expect(listing.ok && listing.backups.find(entry => entry.id === 'id:latest')?.name).toBe(renamed);
  writer.delete(renamed);
  await reopened.runOnce({ upload: true });
  expect(attempts).toEqual([latest]);
  expect(writer.size).toBe(9);
});

it('旧账户在回拨后补传两份包，网盘缺时间时十份内留最新包，另保留新完整包', async () => {
  const { work, photo } = await withPhoto();
  const writer = await signIn('writer');
  await scheduled.runOnce({ upload: true });
  const [original] = await names();
  await cloud.signOut('dropbox');
  revise(work.id, '回拨后有图的版本');
  await scheduled.runOnce({ upload: false });
  const complete = (await names()).find(name => name !== original)!;
  const future = new Date(2099, 0, 1);
  await utimes(join(backupDir, original!), future, future);
  await rm(photo);
  await scheduled.runOnce({ upload: false });
  const latest = (await names()).find(name => name !== original && name !== complete)!;
  const previous = beforeClockRollback(work);
  for (const name of previous) writer.add(name);
  await signIn('writer');
  attempts = [];
  expect((await scheduled.runOnce({ upload: true })).failures).toEqual([]);
  expect(writer).toEqual(new Set([...previous.slice(1), latest, complete]));
  await createScheduled().runOnce({ upload: true });
  expect(attempts.sort()).toEqual([complete, latest].sort());
  const listing = await cloud.listBackups('dropbox');
  expect(listing.ok && listing.backups.filter(item => item.protected).map(item => item.name)).toEqual([complete]);

  // 另一个账户没有这份回执，即使出现相同标识也要按它自己的包名时间判断。
  await cloud.signOut('dropbox');
  const other = await signIn('other');
  other.add(complete);
  other.add(previous[9]!);
  const otherListing = await cloud.listBackups('dropbox');
  expect(otherListing.ok && otherListing.backups.find(item => item.protected)?.name).toBe(previous[9]);
});

it('同分钟内的完整包按备份时间保护，不能按条目数或补传先后决定', async () => {
  const { work, photo } = await withPhoto();
  const writer = await signIn('writer');
  const date = (ms: number) => new Date(2026, 0, 5, 10, 2, 4, ms);
  const earlier = backupName(
    work,
    date(100),
    'auto',
    device,
    { manuscripts: 20, resources: 1, images: 1 },
    { missing: 0, damaged: 0 }
  );
  const later = backupName(
    work,
    date(200),
    'auto',
    device,
    { manuscripts: 1, resources: 1, images: 1 },
    { missing: 0, damaged: 0 }
  );
  writer.add(later);
  writer.add(earlier);
  for (let i = 0; i < 10; i++)
    writer.add(
      backupName(
        work,
        new Date(2026, 0, 6 + i),
        'auto',
        device,
        { manuscripts: 2, resources: 1, images: 1 },
        { missing: 1, damaged: 0 }
      )
    );
  await rm(photo);
  await scheduled.runOnce({ upload: true });
  expect(writer.has(later)).toBe(true);
  expect(writer.has(earlier)).toBe(false);
  const listing = await cloud.listBackups('dropbox');
  expect(listing.ok && listing.backups.find(item => item.protected)?.name).toBe(later);
});

it('云端未收到新完整包时保留旧完整包；重试成功后再轮换，不动其他安装', async () => {
  const { work, photo } = await withPhoto();
  const writer = await signIn('writer');
  const summary = { manuscripts: 1, resources: 1, images: 1 };
  const date = (day: number) => new Date(2020, 0, day);
  const prior = backupName(work, date(1), 'auto', device, summary, { missing: 0, damaged: 0 });
  const other = backupName(work, date(1), 'auto', { ...device, installId: randomUUID() }, summary, {
    missing: 0,
    damaged: 0
  });
  writer.add(prior);
  writer.add(other);
  const incomplete = Array.from({ length: 10 }, (_, i) =>
    backupName(work, date(i + 2), 'auto', device, summary, { missing: 1, damaged: 0 })
  );
  for (const name of incomplete) writer.add(name);
  await rm(photo);
  await scheduled.runOnce({ upload: true });
  expect(writer.has(prior)).toBe(true);
  expect(writer.has(incomplete[0]!)).toBe(false);
  expect(writer.size).toBe(12);
  const listed = await cloud.listBackups('dropbox');
  expect(listed.ok && listed.backups.find(item => item.name === prior)).toMatchObject({ protected: true });
  await writeFile(photo, '图');
  uploadUnavailable = true;
  await scheduled.runOnce({ upload: true });
  expect(writer.has(prior)).toBe(true);
  uploadUnavailable = false;
  await scheduled.runOnce({ upload: true });
  expect(writer.has(prior)).toBe(false);
  expect(writer.has(other)).toBe(true);
  expect(writer.size).toBe(11);
});

it('本机和云端各留本安装最新十份，手动包和其他设备的包照常保留', async () => {
  const { work } = workWithChapter();
  const packages = await signIn('writer');
  const summary = { manuscripts: 1, resources: 0, images: 0 };
  const day = (index: number) => new Date(2020, 2, index, 10, 0);
  const automatic = Array.from({ length: 10 }, (_, index) => backupName(work, day(index + 1), 'auto', device, summary));
  const excluded = [
    backupName(work, day(1), 'manual', device, summary),
    backupName(work, day(1), 'auto', { name: device.name, installId: randomUUID() }, summary),
    '作者存档.chaptale'
  ];
  for (const [index, name] of [...automatic, ...excluded].entries()) {
    const path = join(backupDir, name);
    await writeFile(path, '已有备份');
    await utimes(path, day(index + 1), day(index + 1));
    packages.add(name);
  }

  await scheduled.runOnce({ upload: true });

  const local = await names();
  const added = local.find(name => !automatic.includes(name) && !excluded.includes(name));
  expect(added).toContain(work.id);
  expect(local.sort()).toEqual([...automatic.slice(1), ...excluded, added!].sort());
  expect([...packages].sort()).toEqual(local);
});

it('移动硬盘暂时拔出时保持开启，只通知一次；接回后下次检查继续保存', async () => {
  workWithChapter();
  const ejected = join(root, '移动硬盘');
  await rename(backupDir, ejected);
  await scheduled.runOnce({ upload: true });
  await scheduled.runOnce({ upload: true });
  expect(await scheduled.getState()).toMatchObject({
    settings: { enabled: true, directory: backupDir },
    folderError: expect.stringContaining('找不到备份文件夹'),
    lastBackupAt: null
  });
  expect(failures).toEqual([{ title: '备份文件夹不可用', message: expect.stringContaining('找不到备份文件夹') }]);

  await rename(ejected, backupDir);
  await scheduled.runOnce({ upload: true });
  expect(await names()).toHaveLength(1);
  expect(await scheduled.getState()).toMatchObject({ folderError: null, lastBackupAt: expect.any(Number) });
});

it('退出中止正在上传的包，随后只存本机；下次启动只补传最后一份', async () => {
  const { work } = workWithChapter();
  const packages = await signIn('writer');
  const uploading = Promise.withResolvers<AbortSignal>();
  holdUpload = signal =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      uploading.resolve(signal);
    });

  await scheduled.start();
  const signal = await uploading.promise;
  const [first] = await names();
  const old = new Date('2020-03-01T09:00:00Z');
  await utimes(join(backupDir, first!), old, old);
  value(
    app.executeAuthor({
      method: 'writeWritingGuidelines',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        writingGuidelines: '退出前最后一次保存。'
      }
    })
  );
  await scheduled.close();

  const local = await names();
  const latest = local.find(name => name !== first);
  expect(signal.aborted).toBe(true);
  expect(local).toHaveLength(2);
  expect(packages.size).toBe(0);
  expect(failures).toEqual([]);

  holdUpload = undefined;
  await createScheduled().runOnce({ upload: true });
  expect([...packages]).toEqual([latest]);
});

it('备份文件夹选在应用数据文件夹里时拒绝，原设置不变', async () => {
  const inside = join(dataDir, '备份');
  await mkdir(inside);
  await expect(scheduled.configure({ enabled: true, directory: inside, intervalMinutes: 30 })).rejects.toThrow(
    '备份文件夹不能放在应用数据文件夹里'
  );
  expect((await scheduled.getState()).settings.directory).toBe(backupDir);
});

it('定时备份关着时立即备份照常保存，开关仍关着；没有改动时报告没存', async () => {
  workWithChapter();
  workWithChapter('灯塔');
  await settings.setScheduledBackup({ enabled: false, directory: backupDir, intervalMinutes: 30 });

  await expect(scheduled.runOnce({ upload: true })).resolves.toEqual({ saved: 0, failures: [] });
  expect(await names()).toEqual([]);

  await expect(scheduled.runOnce({ upload: true, manual: true })).resolves.toEqual({ saved: 2, failures: [] });
  expect(await names()).toHaveLength(2);
  await expect(scheduled.runOnce({ upload: true, manual: true })).resolves.toEqual({ saved: 0, failures: [] });
  expect((await scheduled.getState()).settings.enabled).toBe(false);
});

it('导出压缩期间正式保存了新修订，下一轮重新归档新内容，再下一轮无改动时跳过', async () => {
  const { work, chapter } = workWithChapter();
  let injected = false;
  const instance = createScheduled({
    creation: {
      request: async (method, input) => {
        if (method === 'exportWorkPackage' && !injected) {
          injected = true;
          const exporting = app.execute({ method, input });
          const current = value(
            app.executeAuthor({ method: 'readDocument', input: { workId: work.id, documentId: chapter.id } })
          );
          // 导出快照已经取走旧正文，在其压缩落盘期间把正文正式保存为 B。
          value(
            app.executeAuthor({
              method: 'saveDocument',
              input: {
                commandId: randomUUID(),
                workId: work.id,
                documentId: chapter.id,
                expectedRevisionId: current.revisionId,
                title: '第一章',
                format: 'txt',
                content: '压缩期间保存的修订 B。'
              }
            })
          );
          const db = join(dataDir, 'works', work.id, 'work.sqlite');
          const result = await exporting;
          // 确保导出落盘的包时间戳晚于修订 B，但仍早于第三轮无改动场景。
          const pkgPath = (input as { path: string }).path;
          const nextMs = Math.max((await stat(db)).mtimeMs, (await stat(pkgPath)).mtimeMs) + 50;
          await utimes(pkgPath, new Date(nextMs), new Date(nextMs));
          return result;
        }
        return app.execute({ method, input });
      }
    }
  });

  await instance.runOnce({ upload: false });
  const afterFirst = await names();
  expect(afterFirst).toHaveLength(1);

  await instance.runOnce({ upload: false });
  const afterSecond = await names();
  expect(afterSecond).toHaveLength(2);
  // 第三轮作品无改动，不再新增包。
  await instance.runOnce({ upload: false });
  expect(await names()).toEqual(afterSecond);

  const secondName = afterSecond.find(name => !afterFirst.includes(name))!;
  const restored = await importBackup(join(backupDir, secondName), 'copy');
  const restoredDoc = value(
    app.executeAuthor({ method: 'readDocument', input: { workId: restored.work.id, documentId: chapter.id } })
  );
  expect(restoredDoc.content).toBe('压缩期间保存的修订 B。');
});

it('超额清理失败后，作品无改动时下轮仍会补删超额旧包并清除失败状态', async () => {
  const { work } = workWithChapter();
  const summary = { manuscripts: 1, resources: 0, images: 0 };
  const day = (index: number) => new Date(2020, 2, index, 10, 0);
  const automatic = Array.from({ length: 10 }, (_, index) => backupName(work, day(index + 1), 'auto', device, summary));
  for (const [index, name] of automatic.entries()) {
    const file = join(backupDir, name);
    await writeFile(file, '已有备份');
    await utimes(file, day(index + 1), day(index + 1));
  }

  let failDelete = true;
  const instance = createScheduled({
    removeFile: async file => {
      if (failDelete) throw new Error('文件被占用');
      await rm(file, { force: true });
    }
  });

  await instance.runOnce({ upload: false });
  const afterFirst = await names();
  expect(afterFirst).toHaveLength(11);
  expect((await instance.getState()).failures).toEqual([{ title: '作品定时备份失败', message: '文件被占用' }]);

  failDelete = false;
  const secondReport = await instance.runOnce({ upload: false });
  expect(secondReport).toEqual({ saved: 0, failures: [] });
  const afterSecond = await names();
  expect(afterSecond).toHaveLength(10);
  expect(afterSecond).not.toContain(automatic[0]);
  expect((await instance.getState()).failures).toEqual([]);
});

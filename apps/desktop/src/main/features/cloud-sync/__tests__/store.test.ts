import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TokenVault, type SafeStorageLike } from '../../../infra/security/token-vault';
import { CloudAccounts } from '../accounts';
import { createDropboxAdapter } from '../providers/dropbox/provider';
import { CloudSyncStore } from '../store';

/** 内存实现：与 Electron `safeStorage` 同形，只为验证存储行为而非加密强度。 */
const storage: SafeStorageLike = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
  decryptStringAsync: async encrypted => ({ result: encrypted.toString('utf8').replace(/^enc:/, '') })
};

let dir: string;
let file: string;
let store: CloudSyncStore;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'chaptale-cloud-'));
  file = path.join(dir, '.chaptale', 'agent', 'cloud-sync.json');
  store = new CloudSyncStore(new TokenVault(storage), file);
});
afterEach(async () => {
  expect(path.dirname(path.resolve(dir))).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(dir)).toMatch(/^chaptale-cloud-/);
  await rm(dir, { recursive: true, force: true });
});

describe('云同步本机状态', () => {
  it('没有文件时账户为空，不凭空创建目录', async () => {
    expect(await store.listAccounts()).toEqual([]);
    expect(await store.readCredential('dropbox')).toBeNull();
  });
  it('保存后凭据加密落盘，展示投影与凭据读取各自成立', async () => {
    const account = await store.saveAccount({
      provider: 'dropbox',
      accountId: 'writer-id',
      displayName: 'writer@example.com',
      credential: { refreshToken: 'refresh-secret', accessToken: 'access-secret' }
    });

    expect(account.provider).toBe('dropbox');
    expect(account.displayName).toBe('writer@example.com');
    expect(account.connectedAt).toEqual(expect.any(String));
    expect(await store.listAccounts()).toEqual([
      {
        provider: 'dropbox',
        displayName: 'writer@example.com',
        connectedAt: account.connectedAt,
        encryption: 'encrypted'
      }
    ]);
    expect(await store.listBackupAccounts()).toEqual([{ provider: 'dropbox', accountId: 'writer-id' }]);
    expect(await store.readCredential('dropbox')).toEqual({
      refreshToken: 'refresh-secret',
      accessToken: 'access-secret'
    });

    const raw = await readFile(file, 'utf8');

    expect(raw).not.toContain('refresh-secret');
    expect(raw).toContain('writer@example.com');
  });
  it('授权期间系统加密失效时不落盘，重新登录的同意不沿用到下一次', async () => {
    let available = true;
    let opened = 0;
    const vault = new TokenVault({ ...storage, isAsyncEncryptionAvailable: async () => available });
    const local = new CloudSyncStore(vault, file);
    const accounts = new CloudAccounts({
      store: local,
      adapters: [
        {
          ...createDropboxAdapter(),
          oauth: () => ({
            clientId: 'offline',
            authorizeEndpoint: 'https://provider.invalid/authorize',
            scopes: [],
            redirectPort: 0,
            redirectUri: port => `http://127.0.0.1:${port}/`
          }),
          exchangeCode: async () => ({
            credential: { refreshToken: 'offline-token' },
            profile: { accountId: 'offline', displayName: '测试' }
          })
        }
      ],
      openExternal: async url => {
        opened++;
        available = false;
        const params = new URL(url).searchParams;
        const callback = new URL(params.get('redirect_uri')!);
        callback.searchParams.set('code', 'offline-code');
        callback.searchParams.set('state', params.get('state')!);
        await (await fetch(callback)).text();
      }
    });
    expect(await accounts.beginAuth('dropbox')).toMatchObject({ ok: false, code: 'failed' });
    expect(await accounts.getState()).toMatchObject({ encryptionAvailable: false, accounts: [] });
    expect(await accounts.beginAuth('dropbox', true)).toMatchObject({ ok: true, account: { encryption: 'plaintext' } });
    expect(await accounts.beginAuth('dropbox')).toMatchObject({ ok: false, code: 'failed' });
    expect(opened).toBe(2);
    expect(await local.readCredential('dropbox')).toEqual({ refreshToken: 'offline-token' });
  });
  it('旧未加密账户重开时只标记不改写，手动加密失败可重试且不影响另一个账户', async () => {
    const input = {
      provider: 'dropbox' as const,
      displayName: '测试',
      accountId: 'offline',
      credential: { refreshToken: 'offline-token' }
    };
    const locked = new CloudSyncStore(
      new TokenVault({ ...storage, isAsyncEncryptionAvailable: async () => false }),
      file
    );
    await expect(locked.saveAccount(input)).rejects.toThrow('未加密');
    expect(await locked.listAccounts()).toEqual([]);
    const old = await locked.saveAccount({ ...input, allowPlaintext: true });
    await locked.saveAccount({ ...input, provider: 'onedrive', allowPlaintext: true });
    const original = await readFile(file, 'utf8');
    expect((await store.listAccounts())[0]).toEqual({
      provider: 'dropbox',
      displayName: '测试',
      connectedAt: old.connectedAt,
      encryption: 'plaintext'
    });
    expect(await store.readCredential('dropbox')).toEqual(input.credential);
    await expect(locked.encryptAccount('dropbox')).rejects.toThrow('未加密');
    const failing = new CloudSyncStore(
      new TokenVault({
        ...storage,
        encryptStringAsync: async () => {
          throw new Error('加密失败');
        }
      }),
      file
    );
    await expect(failing.encryptAccount('dropbox')).rejects.toThrow('加密失败');
    expect(await readFile(file, 'utf8')).toBe(original);
    await store.encryptAccount('dropbox');
    const reopened = new CloudSyncStore(new TokenVault(storage), file);
    expect(await reopened.listAccounts()).toEqual([
      { ...old, encryption: 'encrypted' },
      expect.objectContaining({ provider: 'onedrive', encryption: 'plaintext' })
    ]);
    expect(await reopened.readCredential('dropbox', 'offline')).toEqual(input.credential);
    await expect(locked.readCredential('dropbox')).rejects.toThrow('密钥环不可用');
    await locked.removeAccount('dropbox');
    expect(await locked.listBackupAccounts()).toEqual([{ provider: 'onedrive', accountId: 'offline' }]);
  });
  it('重新打开同一文件仍能读回凭据，同服务商重复授权按覆盖处理', async () => {
    await store.saveAccount({
      provider: 'dropbox',
      accountId: 'first',
      displayName: '先到',
      credential: { refreshToken: 'first' }
    });
    await store.saveAccount({
      provider: 'dropbox',
      accountId: 'second',
      displayName: '后到',
      credential: { refreshToken: 'second' }
    });

    const reopened = new CloudSyncStore(new TokenVault(storage), file);

    expect(await reopened.listAccounts()).toEqual([expect.objectContaining({ displayName: '后到' })]);
    expect(await reopened.readCredential('dropbox', 'first')).toBeNull();
    expect(await reopened.readCredential('dropbox', 'second')).toEqual({ refreshToken: 'second' });
  });
  it('手改过的条目被逐条丢弃，不牵连同文件里的正常账户', async () => {
    await store.saveAccount({
      provider: 'dropbox',
      accountId: 'ok',
      displayName: '正常',
      credential: { refreshToken: 'ok' }
    });

    const raw = JSON.parse(await readFile(file, 'utf8')) as { accounts: unknown[] };

    raw.accounts.push(
      {
        provider: 'aliyun',
        accountId: 'test',
        displayName: '未知服务商',
        connectedAt: 'x',
        sealed: { encryption: 'encrypted', payload: '' }
      },
      {
        provider: 'onedrive',
        accountId: 'test',
        displayName: '',
        connectedAt: 'x',
        sealed: { encryption: 'encrypted', payload: '' }
      },
      { provider: 'onedrive', accountId: 'test', displayName: '少了凭据', connectedAt: 'x' },
      {
        provider: 'onedrive',
        accountId: 'test',
        displayName: '坏了凭据',
        connectedAt: 'x',
        sealed: { encryption: 'rot13', payload: '' }
      }
    );
    await writeFile(file, JSON.stringify(raw));

    const reopened = new CloudSyncStore(new TokenVault(storage), file);

    expect(await reopened.listAccounts()).toEqual([
      expect.objectContaining({ provider: 'dropbox', displayName: '正常' })
    ]);
  });
});

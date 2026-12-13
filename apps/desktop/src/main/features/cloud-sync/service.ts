import { readFile, stat } from 'node:fs/promises';

import type {
  CloudAuthResult,
  CloudBackup,
  CloudDeleteBackupResult,
  CloudFailure,
  CloudListBackupsResult,
  CloudProvider,
  CloudSyncState
} from '../../../bridge/cloud-sync';
import { CloudAccounts } from './accounts';
import { parseBackupName, protectedBackup, newestRemoteFirst } from './package-name';
import type { CloudCredential, CloudProviderAdapter, CloudRemoteEntry } from './providers/provider-port';
import type { CloudBackupAccount, CloudSyncStore } from './store';

type CloudTarget = CloudProvider | CloudBackupAccount;
type CompleteReceipts = Readonly<Record<string, { completeId?: string }>>;

const isBackup = (entry: CloudRemoteEntry) => entry.kind === 'file' && entry.name.endsWith('.chaptale');

export type CloudSyncServiceOptions = {
  /** 已接入的服务商适配器；未接入的不出现在这里，界面只显示配置说明。 */
  adapters: CloudProviderAdapter[];
  store: CloudSyncStore;
  readBackupReceipts: (account: CloudBackupAccount) => Promise<CompleteReceipts | undefined>;
  /** 打开系统浏览器；装配层注入 `shell.openExternal`。 */
  openExternal: (url: string) => Promise<void>;
};

/** 云端账户入口：服务商可用性、授权、退出，以及应用专属目录里作品包的上传、列出与下载。 */
export class CloudSyncService {
  private readonly accounts: CloudAccounts;

  constructor(private readonly options: CloudSyncServiceOptions) {
    this.accounts = new CloudAccounts(options);
  }

  getState(): Promise<CloudSyncState> {
    return this.accounts.getState();
  }

  /** 授权结束（成功/取消/超时/拒绝）才 resolve，界面据此显示等待状态。 */
  beginAuth(provider: CloudProvider, allowPlaintext?: boolean): Promise<CloudAuthResult> {
    return this.accounts.beginAuth(provider, allowPlaintext);
  }

  async encryptAccount(provider: CloudProvider): Promise<CloudSyncState> {
    await this.options.store.encryptAccount(provider);
    return this.getState();
  }

  async cancelAuth(): Promise<void> {
    this.accounts.cancelAuth();
  }

  /** 只清除本机凭据，不调用服务商撤销接口。 */
  async signOut(provider: CloudProvider): Promise<CloudSyncState> {
    await this.options.store.removeAccount(provider);
    return this.getState();
  }

  listBackupAccounts(): Promise<CloudBackupAccount[]> {
    return this.options.store.listBackupAccounts();
  }

  /** 适配器先按服务商上限检查大小，再读取作品包。 */
  uploadBackup(
    target: CloudTarget,
    name: string,
    path: string,
    signal?: AbortSignal
  ): Promise<{ ok: true; entry: CloudRemoteEntry } | CloudFailure> {
    return this.withAccount(target, async (adapter, credential) => {
      signal?.throwIfAborted();
      const { size } = await stat(path);
      const entry = await adapter.upload({
        credential,
        name,
        size,
        readBytes: () => readFile(path, { signal }),
        signal
      });
      if (!entry.id || !entry.name) throw new Error('网盘未返回文件标识或名称，无法确认上传结果');
      return { ok: true, entry };
    });
  }

  async listBackups(target: CloudTarget, signal?: AbortSignal): Promise<CloudListBackupsResult> {
    // 恢复列表按当前账户读回执，并用同一账户取云端清单。定时备份已有本轮进度，不重复读盘。
    let receipts: CompleteReceipts | undefined;
    if (typeof target === 'string') {
      try {
        const account = (await this.listBackupAccounts()).find(item => item.provider === target);
        if (account) {
          target = account;
          receipts = await this.options.readBackupReceipts(account);
        }
      } catch (error) {
        return {
          ok: false,
          code: 'failed',
          message: `读取备份进度失败：${error instanceof Error ? error.message : String(error)}`
        };
      }
    }
    return this.withAccount(target, async (adapter, credential) => {
      const groups = new Map<string, { completeId?: string; items: CloudBackup[] }>();
      const backups: CloudBackup[] = [];
      for (const { id, name, modifiedAt, size } of (await adapter.listEntries({ credential, signal })).filter(
        isBackup
      )) {
        const info = parseBackupName(name);
        const backup: CloudBackup = { id, name, modifiedAt, size, ...(info && { info }) };
        backups.push(backup);
        if (info?.kind !== 'auto') continue;
        const key = info.installIdPrefix + ':' + info.workId;
        const group = groups.get(key) ?? { completeId: receipts?.[info.workId]?.completeId, items: [] };
        group.items.push(backup);
        groups.set(key, group);
      }
      for (const { items, completeId } of groups.values()) {
        const keep = protectedBackup(items.sort(newestRemoteFirst), completeId);
        if (keep) keep.protected = true;
      }
      return { ok: true, backups };
    });
  }

  downloadBackup(provider: CloudProvider, fileId: string): Promise<{ ok: true; bytes: Uint8Array } | CloudFailure> {
    return this.withAccount(provider, async (adapter, credential) => ({
      ok: true,
      bytes: await adapter.download({ credential, fileId })
    }));
  }

  deleteBackup(target: CloudTarget, fileId: string, signal?: AbortSignal): Promise<CloudDeleteBackupResult> {
    return this.withAccount<CloudDeleteBackupResult>(target, async (adapter, credential) => {
      await adapter.remove({ credential, entryId: fileId, signal });
      return { ok: true };
    });
  }

  /** 未登录按账户给出的原因返回；服务商请求失败统一报成网络错误，带上服务商的说明。 */
  private async withAccount<T>(
    target: CloudTarget,
    action: (adapter: CloudProviderAdapter, credential: CloudCredential) => Promise<T>
  ): Promise<T | CloudFailure> {
    const ready =
      typeof target === 'string'
        ? await this.accounts.requireCredential(target)
        : await this.accounts.requireCredential(target.provider, target.accountId);
    if (!ready.ok) return ready;
    try {
      return await action(ready.adapter, ready.credential);
    } catch (error) {
      return { ok: false, code: 'network', message: error instanceof Error ? error.message : String(error) };
    }
  }
}

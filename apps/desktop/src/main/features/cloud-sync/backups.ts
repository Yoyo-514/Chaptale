import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { CreationResult, WorkPackageExport, WorkPackageInfo } from '@chaptale/creation/contracts';

import type {
  CloudBackupProgress,
  CloudBackupWorkArgs,
  CloudBackupWorkResult,
  CloudBackupFileArgs,
  CloudDownloadBackupResult
} from '../../../bridge/cloud-sync';
import { backupName, type BackupDevice } from './package-name';
import type { CloudSyncService } from './service';

/** 发起下载的页面生命周期；页面销毁或重载离开后回收其尚未清理的临时作品包。 */
export interface DownloadOwner {
  isDestroyed(): boolean;
  onDispose(listener: () => void): () => void;
}

/** 作品与云端之间的往返：备份时先导出作品包再上传，恢复时把云端的包下载到临时目录交给导入流程。 */
export class CloudBackups {
  /** 只清理由本进程下载、已交给恢复流程的作品包；删除成功后才移除登记并解绑页面监听。 */
  private readonly downloads = new Map<string, { release?: () => void }>();

  constructor(
    private readonly cloud: CloudSyncService,
    /** 把作品导出成本机路径上的作品包。 */
    private readonly exportWork: (workId: string, path: string) => Promise<CreationResult<WorkPackageExport>>,
    private readonly inspectPackage: (path: string) => Promise<CreationResult<WorkPackageInfo>>,
    private readonly device: () => Promise<BackupDevice>,
    private readonly removeDir: (dir: string) => Promise<void> = dir => rm(dir, { recursive: true, force: true })
  ) {}

  async backupWork(
    { workId, target }: CloudBackupWorkArgs,
    onUpload: (progress: CloudBackupProgress) => void
  ): Promise<CloudBackupWorkResult> {
    const accounts = await this.cloud.listBackupAccounts();
    const selected = accounts.filter(({ provider }) => target === 'all' || provider === target);
    if (!selected.length) return { ok: false, code: 'not-signed-in', message: '请先登录云端账号' };

    const dir = await mkdtemp(join(tmpdir(), 'chaptale-backup-'));
    try {
      const path = join(dir, 'work.chaptale');
      const exported = await this.exportWork(workId, path);
      if (!exported.ok) return { ok: false, code: 'failed', message: exported.error.message };
      const info = await this.inspectPackage(path);
      if (!info.ok) return { ok: false, code: 'failed', message: info.error.message };
      const { work, summary } = info.value;
      const name = backupName(work, new Date(), 'manual', await this.device(), summary);
      const uploads: Extract<CloudBackupWorkResult, { ok: true }>['uploads'] = [];
      for (const [index, account] of selected.entries()) {
        onUpload({ provider: account.provider, current: index + 1, total: selected.length });
        const uploaded = await this.cloud.uploadBackup(account, name, path);
        uploads.push({ provider: account.provider, result: uploaded.ok ? { ok: true } : uploaded });
      }
      return { ok: true, uploads };
    } finally {
      await this.removeDir(dir);
    }
  }

  async downloadBackup(
    { provider, fileId }: CloudBackupFileArgs,
    owner?: DownloadOwner
  ): Promise<CloudDownloadBackupResult> {
    let disposed = owner?.isDestroyed() ?? false;
    let registeredPath: string | null = null;
    const dispose = () => {
      disposed = true;
      if (registeredPath) void this.discardDownload(registeredPath).catch(() => undefined);
    };
    const release = owner && !disposed ? owner.onDispose(dispose) : undefined;
    if (disposed) {
      release?.();
      return { ok: false, code: 'canceled', message: '窗口已关闭，已取消下载' };
    }

    let result: Awaited<ReturnType<CloudSyncService['downloadBackup']>>;
    try {
      result = await this.cloud.downloadBackup(provider, fileId);
    } catch (cause) {
      release?.();
      throw cause;
    }
    if (!result.ok) {
      release?.();
      return result;
    }
    if (disposed || owner?.isDestroyed()) {
      release?.();
      return { ok: false, code: 'canceled', message: '窗口已关闭，已取消下载' };
    }

    const dir = await mkdtemp(join(tmpdir(), 'chaptale-restore-'));
    const path = join(dir, 'backup.chaptale');
    try {
      await writeFile(path, result.bytes);
    } catch (cause) {
      release?.();
      await this.removeDir(dir).catch(() => undefined);
      throw cause;
    }
    // 写盘期间发起页面可能已关闭或重载：先登记再清理，若暂时被占用仍保留重试与退出回收入口。
    if (disposed || owner?.isDestroyed()) {
      this.downloads.set(path, { release });
      await this.discardDownload(path).catch(() => undefined);
      return { ok: false, code: 'canceled', message: '窗口已关闭，已取消下载' };
    }
    registeredPath = path;
    this.downloads.set(path, { release });
    return { ok: true, path };
  }

  async discardDownload(path: string): Promise<void> {
    const entry = this.downloads.get(path);
    if (!entry) return;
    await this.removeDir(dirname(path));
    this.downloads.delete(path);
    entry.release?.();
  }

  /** 应用退出时回收所有尚未清理的恢复临时包；单条失败不阻塞其余清理。 */
  async disposeAll(): Promise<void> {
    for (const path of Array.from(this.downloads.keys())) {
      await this.discardDownload(path).catch(() => undefined);
    }
  }
}

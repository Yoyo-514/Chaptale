import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { CreationClient } from '@chaptale/creation/contracts';

import { CLOUD_PROVIDER_LABELS } from '../../../bridge/cloud-sync';
import type {
  ScheduledBackupFailure,
  ScheduledBackupNotice,
  ScheduledBackupReport,
  ScheduledBackupSettings,
  ScheduledBackupState
} from '../../../bridge/scheduled-backup';
import type { SettingsService } from '../../core/settings/service';
import { readOptionalTextFile, writeJsonFile } from '../../infra/filesystem/files';
import { parseBackupName, protectedBackup, type BackupDevice } from '../cloud-sync/package-name';
import type { CloudSyncService } from '../cloud-sync/service';
import type { CloudBackupAccount } from '../cloud-sync/store';
import { syncBackupAccount, type BackupReceipts, type BackupTargets } from './cloud';
import { assertBackupDirectory, AUTO_BACKUP_LIMIT, packageValue, saveLocalBackup, scanLocalBackups } from './local';

type LocalBackupRecord = {
  name: string;
  sourceModifiedAt: number;
  packageModifiedAt: number;
  protectedName?: string;
  version?: string;
  notice?: ScheduledBackupNotice;
  issues?: string;
};
type BackupProgress = {
  local?: { directory: string; at: number; works?: Record<string, LocalBackupRecord> };
  uploaded?: Record<string, BackupReceipts>;
};

function describeIncomplete(
  created: Awaited<ReturnType<typeof saveLocalBackup>>,
  protectedItem: { name: string } | undefined
): ScheduledBackupNotice {
  const { missing, damaged } = created.inventory;
  const info = protectedItem && parseBackupName(protectedItem.name);
  const protection = info?.integrity
    ? `已保留 ${new Date(info.at).toLocaleString('zh-CN')} 的完整备份。`
    : info
      ? '已保留最近一份旧备份，完整性未知。'
      : '当前还没有完整备份。';
  const items = [
    ...missing.map(file => (file.trashed ? '回收站 · ' : file.kind === 'attachment' ? '会话附件 · ' : '') + file.name),
    ...damaged.map(name => '历史损坏：' + name)
  ];
  return {
    title: `《${created.title}》已备份，${missing.length ? '缺少 ' + missing.length + ' 个文件' : '会话历史损坏'}`,
    message: [protection, ...items].join('\n')
  };
}

type ScheduledWorkBackupOptions = {
  creation: Pick<CreationClient, 'request'>;
  settings: SettingsService;
  dataDirectory: () => Promise<string>;
  cloud: CloudSyncService;
  device: () => Promise<BackupDevice>;
  onChange: () => void;
  onFailure: (failure: ScheduledBackupFailure) => void;
  onNotice: (notice: ScheduledBackupNotice) => void;
  removeFile?: (path: string) => Promise<void>;
};

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function folderFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return '找不到备份文件夹。请接回存储设备，或更换备份位置。';
  if (code === 'EACCES' || code === 'EPERM') return '无法访问备份文件夹。请检查权限，或更换备份位置。';
  return failureMessage(error);
}

async function readProgress(path: string): Promise<BackupProgress> {
  const raw = await readOptionalTextFile(path);
  return raw === undefined ? {} : (JSON.parse(raw) as BackupProgress);
}

function progressPathIn(data: string): string {
  return join(data, 'scheduled-backup.json');
}

function accountKey(account: CloudBackupAccount): string {
  return `${account.provider}:${account.accountId}`;
}

export async function readBackupReceipts(data: string, account: CloudBackupAccount) {
  const progress = await readProgress(progressPathIn(data));
  return progress.uploaded?.[accountKey(account)];
}

/** 作品宿主先完成本机保存，再按账户补传最新包和最近完整包。 */
export class ScheduledWorkBackups {
  private folderIssue: { directory: string; message: string } | null = null;
  private readonly failed = new Map<string, ScheduledBackupFailure>();
  private running?: Promise<ScheduledBackupReport>;
  private cloudAbort?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private ready = false;
  private closing = false;

  private readonly removeFile: (path: string) => Promise<void>;

  constructor(private readonly options: ScheduledWorkBackupOptions) {
    this.removeFile = options.removeFile ?? (file => rm(file, { force: true }));
  }

  async getState(): Promise<ScheduledBackupState> {
    const settings = await this.options.settings.readScheduledBackup();
    const progress = settings.directory ? await readProgress(progressPathIn(await this.options.dataDirectory())) : {};
    return {
      settings,
      lastBackupAt: progress.local?.directory === settings.directory ? progress.local.at : null,
      folderError: this.folderIssue?.directory === settings.directory ? this.folderIssue.message : null,
      failures: [...this.failed.values()],
      notices:
        progress.local?.directory === settings.directory
          ? Object.values(progress.local.works ?? {}).flatMap(item => (item.notice ? [item.notice] : []))
          : []
    };
  }

  /** 作品宿主第一次就绪后，检查一轮并开始计时。 */
  async start(): Promise<void> {
    if (this.ready || this.closing) return;
    this.ready = true;
    this.schedule(await this.options.settings.readScheduledBackup(), true);
  }

  async configure(settings: ScheduledBackupSettings): Promise<ScheduledBackupState> {
    const previous = await this.options.settings.readScheduledBackup();
    const changedFolder = settings.directory !== previous.directory;
    if (settings.enabled && !settings.directory) throw new Error('请先选择备份文件夹');
    if (changedFolder && settings.directory) {
      await assertBackupDirectory(settings.directory, await this.options.dataDirectory());
    }
    await this.options.settings.setScheduledBackup(settings);
    if (changedFolder) {
      this.folderIssue = null;
      this.failed.delete('local');
    }
    if (!settings.enabled || changedFolder) this.cloudAbort?.abort();
    if (settings.enabled !== previous.enabled || settings.intervalMinutes !== previous.intervalMinutes) {
      this.schedule(settings, !previous.enabled);
    }
    this.options.onChange();
    return this.getState();
  }

  /** 取消在途云端请求，等本机保存结束，再做一轮只保存到本机的检查。 */
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    this.cloudAbort?.abort();
    await this.running?.catch(error => this.fail('local', '作品定时备份失败', failureMessage(error)));
    if (this.ready) await this.runOnce({ upload: false });
  }

  /** manual 为作者点「立即备份」：定时备份关着也照常检查。同时只跑一轮，后来的请求等这一轮的结果。 */
  runOnce({ upload, manual = false }: { upload: boolean; manual?: boolean }): Promise<ScheduledBackupReport> {
    if (this.running) return this.running;
    const controller = new AbortController();
    this.cloudAbort = controller;
    this.running = this.backup(upload, manual, controller.signal).finally(() => {
      this.running = undefined;
      this.cloudAbort = undefined;
    });
    return this.running;
  }

  private schedule(settings: ScheduledBackupSettings, checkNow: boolean): void {
    clearInterval(this.timer);
    if (!this.ready || this.closing || !settings.enabled) return;
    const check = () => {
      // 等旧轮收尾的检查可能落在退出之后。
      if (this.closing) return;
      void this.runOnce({ upload: true }).catch(error => this.fail('local', '作品定时备份失败', failureMessage(error)));
    };
    this.timer = setInterval(check, settings.intervalMinutes * 60_000);
    this.timer.unref();
    if (checkNow) {
      // 关闭后马上重开时，要等旧轮收尾，再按刚保存的设置检查。
      if (this.running) void this.running.then(check, check);
      else check();
    }
  }

  private async backup(upload: boolean, manual: boolean, signal: AbortSignal): Promise<ScheduledBackupReport> {
    let saved = 0;
    let skipped = 0;
    const notices: ScheduledBackupNotice[] = [];
    const report = () => ({
      saved,
      failures: [...this.failed.values()],
      ...(notices.length && { notices }),
      ...(skipped && { skipped })
    });
    const { enabled, directory } = await this.options.settings.readScheduledBackup();
    if ((!enabled && !manual) || !directory) return report();
    const data = await this.options.dataDirectory();
    const device = await this.options.device();
    let scan;
    try {
      await assertBackupDirectory(directory, data);
      scan = await scanLocalBackups(directory, device);
    } catch (error) {
      this.folderIssue = { directory, message: folderFailure(error) };
      this.fail('local', '备份文件夹不可用', this.folderIssue.message);
      return report();
    }
    if (this.folderIssue) {
      this.folderIssue = null;
      this.options.onChange();
    }

    const progressPath = progressPathIn(data);
    const progress = await readProgress(progressPath);
    const saveProgress = () => writeJsonFile(progressPath, progress);
    // 换目录或删过本机包后，同一分钟再备份也要避开已上传的名字。
    for (const receipts of Object.values(progress.uploaded ?? {})) {
      for (const { name, completeThrough } of Object.values(receipts)) {
        if (name) scan.names.add(name.toLowerCase());
        if (completeThrough) scan.names.add(completeThrough.toLowerCase());
      }
    }
    const changedDirectory = Boolean(progress.local && progress.local.directory !== directory);
    const localWorks: Record<string, LocalBackupRecord> = changedDirectory ? {} : { ...progress.local?.works };
    const sources = packageValue(await this.options.creation.request('listWorkBackupSources', {}));
    const newest: BackupTargets = new Map();
    let localFailure: string | undefined;
    let progressChanged = false;
    const workFailures = new Map<string, string>();
    const currentWorks = new Set(sources.map(source => source.workId));
    for (const [id, record] of Object.entries(localWorks))
      if (record.notice && !currentWorks.has(id)) {
        delete record.notice;
        delete record.issues;
        progressChanged = true;
      }
    for (const source of sources) {
      const { workId } = source;
      // 来源不可读或导出失败时，该书的旧包不参与本轮清理、补传和云端轮换。
      if ('error' in source) {
        workFailures.set(`work:${workId}`, source.error);
        continue;
      }
      const { modifiedAt } = source;
      const backups = scan.byWork.get(workId) ?? [];
      const recorded = localWorks[workId];
      if (manual) skipped += source.skipped;
      // 回拨后旧包的修改时间可能更大。包名和落盘时间仍与回执一致时，以回执为准。
      const position = backups.findIndex(
        item => item.name === recorded?.name && item.modifiedAt === recorded.packageModifiedAt
      );
      if (position > 0) backups.unshift(...backups.splice(position, 1));
      const baseline = position >= 0 ? recorded : undefined;
      // 最新包不完整时，重启补传也要认出回拨后最后一次成功保存的完整包。
      let protectedItem = backups.find(item => item.name === baseline?.protectedName) ?? protectedBackup(backups);
      // 以快照前采样的归档版本判断改动，避免未关联文件引发备份，也能识别保留旧时间的补回。
      const changed =
        baseline?.version !== undefined
          ? baseline.version !== source.version
          : !backups[0] || (baseline?.sourceModifiedAt ?? backups[0].modifiedAt) < modifiedAt;
      if (changedDirectory || changed) {
        try {
          const created = await saveLocalBackup(this.options.creation, workId, directory, device, scan.names);
          backups.unshift(created);
          saved++;
          const next: LocalBackupRecord = {
            name: created.name,
            sourceModifiedAt: modifiedAt,
            packageModifiedAt: created.modifiedAt,
            version: source.version
          };
          const { missing, damaged } = created.inventory;
          if (missing.length || damaged.length) {
            next.issues = JSON.stringify([missing.map(file => file.key).sort(), [...damaged].sort()]);
            next.protectedName = protectedItem?.name;
            next.notice = describeIncomplete(created, protectedItem);
            if (recorded?.issues !== next.issues) this.options.onNotice(next.notice);
          } else {
            protectedItem = created;
            if (recorded?.notice) {
              const recovered = { title: `《${created.title}》已恢复完整备份`, message: '此前报告的文件问题已解决。' };
              this.options.onNotice(recovered);
              if (manual) notices.push(recovered);
            }
          }
          localWorks[workId] = next;
          progress.local = { directory, at: Date.now(), works: localWorks };
          progressChanged = true;
        } catch (error) {
          workFailures.set(`work:${workId}`, failureMessage(error));
          continue;
        }
      }
      // 保留规则独立于本轮是否新增包：上次清理失败后，下轮无改动也继续补删超额旧包。
      const notice = localWorks[workId]?.notice;
      if (notice) notices.push(notice);
      for (const old of backups.slice(AUTO_BACKUP_LIMIT)) {
        if (old === protectedItem) continue;
        try {
          await this.removeFile(join(directory, old.name));
        } catch (error) {
          localFailure ??= failureMessage(error);
        }
      }
      if (backups[0]) {
        const complete =
          protectedItem && parseBackupName(protectedItem.name)?.integrity ? protectedItem.name : undefined;
        newest.set(workId, { name: backups[0].name, complete });
      }
    }
    if (progressChanged) {
      if (progress.local) progress.local.works = localWorks;
      await saveProgress();
      this.options.onChange();
    }
    for (const key of this.failed.keys()) {
      if (key.startsWith('work:') && !workFailures.has(key)) this.recover(key);
    }
    for (const [key, message] of workFailures) this.fail(key, '作品定时备份失败', message);
    if (localFailure) this.fail('local', '作品定时备份失败', localFailure);
    else this.recover('local');
    if (!upload || signal.aborted || !newest.size) return report();

    const { cloud } = this.options;
    for (const account of await cloud.listBackupAccounts()) {
      if (signal.aborted) return report();
      const key = accountKey(account);
      const accounts = (progress.uploaded ??= {});
      const title = `${CLOUD_PROVIDER_LABELS[account.provider]} 定时备份失败`;
      try {
        if (!accounts[key]) {
          // 首次看到这个账户时不追溯旧包；记下起点，即使本次上传中断也不会下轮倒灌。
          const initial: BackupReceipts = {};
          for (const [id, { name, complete }] of newest)
            if (complete && complete !== name) initial[id] = { completeThrough: complete };
          accounts[key] = initial;
          await saveProgress();
        }
        const result = await syncBackupAccount({
          cloud,
          account,
          directory,
          device,
          latest: newest,
          receipts: accounts[key],
          saveProgress,
          signal
        });
        if (!result || signal.aborted) continue;
        if (result.failure) this.fail(key, title, result.failure);
        else this.recover(key);
      } catch (error) {
        if (!signal.aborted) this.fail(key, title, failureMessage(error));
      }
    }
    return report();
  }

  /** 同一项失败只通知一次；原因变了，状态栏提示跟着更新。 */
  private fail(key: string, title: string, message: string): void {
    const known = this.failed.get(key);
    if (known?.title === title && known.message === message) return;
    this.failed.set(key, { title, message });
    if (!known) this.options.onFailure({ title, message });
    this.options.onChange();
  }

  private recover(key: string): void {
    if (this.failed.delete(key)) this.options.onChange();
  }
}

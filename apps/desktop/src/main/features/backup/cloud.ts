import { join } from 'node:path';

import { protectedBackup, newestRemoteFirst, type BackupDevice } from '../cloud-sync/package-name';
import type { CloudSyncService } from '../cloud-sync/service';
import type { CloudBackupAccount } from '../cloud-sync/store';
import { AUTO_BACKUP_LIMIT, ownAutoBackup } from './local';

type Receipt = { name?: string; completeThrough?: string; needsPruning?: true };
export type BackupTargets = Map<string, { name: string; complete?: string }>;
export type BackupReceipts = Record<string, Receipt>;

type RemoteBackup = { id: string; name: string; at: string; modifiedAt?: string };

/** 只处理比回执更新的本机包。回执先于删除旧包保存，清理失败只重试清理。 */
export async function syncBackupAccount({
  cloud,
  account,
  directory,
  device,
  latest,
  receipts,
  saveProgress,
  signal
}: {
  cloud: CloudSyncService;
  account: CloudBackupAccount;
  directory: string;
  device: BackupDevice;
  latest: BackupTargets;
  receipts: BackupReceipts;
  saveProgress: () => Promise<void>;
  signal: AbortSignal;
}): Promise<{ failure: string | null } | null> {
  const pending = [];
  for (const [workId, target] of latest) {
    const receipt = receipts[workId] ?? {};
    const names: string[] = [];
    if (
      target.complete &&
      target.complete !== target.name &&
      target.complete !== receipt.completeThrough &&
      target.complete !== receipt.name
    )
      names.push(target.complete);
    if (target.name !== receipt.name) names.push(target.name);
    if (names.length || receipt.needsPruning) pending.push({ workId, target, names, receipt });
  }
  if (signal.aborted || !pending.length) return null;

  const listing = await cloud.listBackups(account, signal);
  if (!listing.ok) {
    return signal.aborted || listing.code === 'not-signed-in' ? null : { failure: listing.message };
  }
  const remote = new Map<string, RemoteBackup[]>();
  for (const entry of listing.backups) {
    const info = ownAutoBackup(entry.name, device);
    if (!info) continue;
    const backups = remote.get(info.workId) ?? [];
    backups.push({ ...entry, at: info.at });
    remote.set(info.workId, backups);
  }

  let failure: string | null = null;
  for (const { workId, target, names, receipt } of pending) {
    const backups = remote.get(workId) ?? [];
    for (const name of names) {
      if (signal.aborted) return null;
      // 已上传但未拿到回执时，只补记进度。两份分别确认，一份失败仍上传另一份。
      if (!backups.some(entry => entry.name === name)) {
        const uploaded = await cloud.uploadBackup(account, name, join(directory, name), signal);
        if (!uploaded.ok) {
          if (signal.aborted || uploaded.code === 'not-signed-in') return null;
          failure ??= uploaded.message;
          continue;
        }
        const info = ownAutoBackup(uploaded.entry.name, device);
        if (info) backups.push({ ...uploaded.entry, at: info.at });
      }
      if (name === target.complete) receipt.completeThrough = name;
      if (name === target.name) receipt.name = name;
      if (backups.length > AUTO_BACKUP_LIMIT) receipt.needsPruning = true;
      receipts[workId] = receipt;
      await saveProgress();
    }
    if (!receipt.needsPruning) continue;
    // 仅根据本账户已收到的包决定保护对象，不能用本机成功替代云端回执。
    const keep = protectedBackup(backups.sort(newestRemoteFirst));
    let pruned = true;
    for (const old of backups.slice(AUTO_BACKUP_LIMIT)) {
      if (old === keep) continue;
      if (signal.aborted) return null;
      const removed = await cloud.deleteBackup(account, old.id, signal);
      if (!removed.ok) {
        if (signal.aborted || removed.code === 'not-signed-in') return null;
        failure ??= removed.message;
        pruned = false;
        break;
      }
    }
    if (pruned) {
      delete receipt.needsPruning;
      await saveProgress();
    }
  }
  return { failure };
}

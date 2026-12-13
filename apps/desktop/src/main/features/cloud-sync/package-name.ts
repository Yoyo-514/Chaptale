import type { WorkPackageSummary } from '@chaptale/creation/contracts';

import type { CloudBackup, CloudBackupInfo } from '../../../bridge/cloud-sync';

/** 调用方按同一部作品、同一安装、从新到旧传入自动包。最近十份内的保护对象只计一次。 */
export function protectedBackup<T extends { name: string; id?: string }>(backups: readonly T[], completeId?: string) {
  // 仅本机有上传回执。其他安装、无回执或作者已删除该包时，按现存包的时间选取。
  if (completeId) {
    const confirmed = backups.find(item => item.id === completeId);
    if (confirmed) return confirmed;
  }
  let unknown: T | undefined;
  for (const item of backups) {
    const integrity = parseBackupName(item.name)?.integrity;
    if (!integrity) unknown ??= item;
    else if (!integrity.missing && !integrity.damaged) return item;
  }
  return unknown;
}

/** 只对已识别来源的自动包排序；网盘时间可能使用不同的时区偏移。 */
export function newestRemoteFirst(a: CloudBackup, b: CloudBackup) {
  const left = a.info!.at;
  const right = b.info!.at;
  return (
    Date.parse(b.modifiedAt ?? right) - Date.parse(a.modifiedAt ?? left) ||
    right.localeCompare(left) ||
    b.name.localeCompare(a.name, 'zh-CN', { numeric: true })
  );
}

/** 备份出自哪台电脑的哪份安装；电脑名只用于显示，安装 ID 区分同名电脑。 */
export type BackupDevice = { name: string; installId: string };

const two = (value: number) => String(value).padStart(2, '0');
/** 两家网盘和 Windows 都不接受的文件名字符。 */
const unsafe = /[\\/:*?"<>|]/g;

/**
 * 备份文件名：标题、本机备份时间、手动或自动、电脑名、安装 ID 前 8 位、作品 ID、条目数。
 * 恢复列表靠它按作品分组并标出来源，所以手动与自动备份用同一格式。
 */
export function backupName(
  work: { id: string; title: string },
  at: Date,
  kind: CloudBackupInfo['kind'],
  device: BackupDevice,
  { manuscripts, resources, images }: WorkPackageSummary,
  integrity?: CloudBackupInfo['integrity']
): string {
  const time = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}_${two(at.getHours())}${two(at.getMinutes())}`;
  // 网盘写入顺序可能与生成顺序相反，补传时也要能区分同一分钟内的两份包。
  const subminute = two(at.getSeconds()) + String(at.getMilliseconds()).padStart(3, '0');
  return [
    work.title.replace(unsafe, '_'),
    subminute === '00000' ? time : time + subminute,
    kind,
    device.name.replace(unsafe, '_'),
    device.installId.slice(0, 8),
    work.id,
    `m${manuscripts}-r${resources}-i${images}${integrity ? `-f${integrity.missing}-h${integrity.damaged}` : ''}.chaptale`
  ].join('_');
}

const pattern =
  /^(.*)_(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(?:(\d{2})(\d{3}))?_(manual|auto)_(.+)_([0-9a-f]{8})_([0-9a-f-]{36})_m(\d+)-r(\d+)-i(\d+)(?:-f(\d+)-h(\d+))?(?: \(\d+\)| \d+)?\.chaptale$/;

/** 读回备份名；重名编号不影响识别。 */
export function parseBackupName(name: string): (CloudBackupInfo & { installIdPrefix: string }) | null {
  const match = pattern.exec(name);
  if (!match) return null;
  const [
    ,
    title,
    year,
    month,
    day,
    hour,
    minute,
    second = '0',
    millisecond = '0',
    kind,
    device,
    installIdPrefix,
    workId,
    manuscripts,
    resources,
    images,
    missing,
    damaged
  ] = match;
  return {
    workId: workId!,
    installIdPrefix: installIdPrefix!,
    title: title!,
    at: new Date(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      Number(millisecond)
    ).toISOString(),
    kind: kind as CloudBackupInfo['kind'],
    device: device!,
    summary: { manuscripts: Number(manuscripts), resources: Number(resources), images: Number(images) },
    ...(missing !== undefined && { integrity: { missing: Number(missing), damaged: Number(damaged) } })
  };
}

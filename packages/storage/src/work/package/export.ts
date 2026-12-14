import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import type { Work, WorkPackageExport } from '@chaptale/creation/contracts';

import { workDatabaseFile } from '../database.ts';
import { contentSchema, writePackage } from './format.ts';
import { packageDirectories, scanFiles, resource, type HistoryIndex } from './inventory.ts';

function treeModifiedAt(file: string): number {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 0;
  let latest = stat.mtimeMs;
  // 目录自己的时间也算：删掉最后一个附件或技能后，目录里可能已无文件可查。
  if (stat.isDirectory()) {
    for (const name of readdirSync(file)) latest = Math.max(latest, treeModifiedAt(path.join(file, name)));
  }
  return latest;
}

/** 旧进度以时间比较；新进度只比较会进入包的文件，连同缺失、补回与保留原时间的复制。 */
export function workBackupSource(
  rootDir: string,
  work: Work,
  db: Database.Database,
  previous: HistoryIndex,
  next: HistoryIndex
) {
  const { skills, files } = packageDirectories(rootDir, work.id);
  const stamps: string[] = [];
  const { actual, registered, inventory, historyTime } = scanFiles(rootDir, work.id, db, undefined, {
    previous,
    next,
    stamps
  });
  const databaseTime = treeModifiedAt(workDatabaseFile(rootDir, work.id));
  const skillTime = treeModifiedAt(skills);
  let modifiedAt = Math.max(
    work.updatedAt,
    databaseTime,
    historyTime,
    skillTime,
    lstatSync(files, { throwIfNoEntry: false })?.mtimeMs ?? 0
  );
  for (const key of registered) {
    const file = actual.get(key)!;
    const stat = lstatSync(file.path);
    modifiedAt = Math.max(modifiedAt, stat.mtimeMs);
    stamps.push(key + ':' + stat.size + ':' + stat.mtimeMs + ':' + stat.ctimeMs);
  }
  const version = JSON.stringify([work.updatedAt, databaseTime, skillTime, stamps.sort()]);
  return { workId: work.id, modifiedAt, version, skipped: inventory.unlinked.length };
}

/** 技能正文及其引用以相对路径归档；根目录只取技能目录和停用设置。 */
function archiveSkills(database: Database.Database, root: string): void {
  if (!existsSync(root)) return;
  const insert = database.prepare('INSERT INTO package_skills VALUES (?, ?)');
  function visit(prefix: string): void {
    for (const item of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
      if (!prefix && (item.name === '.trash' || (!item.isDirectory() && item.name !== '.disabled.json'))) continue;
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) visit(relative);
      else insert.run(relative, readFileSync(path.join(root, relative)));
    }
  }
  visit('');
}

export function inspectWorkFiles(rootDir: string, workId: string, database: Database.Database) {
  return scanFiles(rootDir, workId, database).inventory;
}

function archiveFiles(database: Database.Database, rootDir: string, workId: string, include: readonly string[]) {
  const insertSession = database.prepare('INSERT INTO package_sessions VALUES (?, ?)');
  const insertAttachment = database.prepare('INSERT INTO package_session_attachments VALUES (?, ?, ?, ?)');
  const insertFile = database.prepare('INSERT INTO package_files VALUES (?, ?, ?)');
  let sessions = 0;
  const { actual, inventory } = scanFiles(rootDir, workId, database, ({ name, data }) => {
    insertSession.run(name, data);
    sessions++;
  });
  const selected = new Set(include);
  const extras = new Set(inventory.unlinked.map(item => item.key));
  for (const key of selected) if (!extras.has(key)) throw new Error('选中的未关联文件已变化，请重新选择');
  const packed = [];
  for (const { file, path: location, parts } of actual.values()) {
    const unlinked = extras.has(file.key);
    if (unlinked && !selected.has(file.key)) continue;
    const data = readFileSync(location);
    if (file.kind === 'attachment' && parts.length === 3) {
      insertAttachment.run(...parts, data);
    } else if (file.kind === 'resource' && parts.length === 2) {
      insertFile.run(...parts, data);
    } else {
      // 位于资料根目录或额外子目录的文件没有条目 ID，包内给它独立的位置。
      const id = randomUUID();
      insertFile.run(id, file.name, data);
      file.key = resource(id, file.name).key;
    }
    if (unlinked) packed.push({ ...file, size: data.length });
  }
  return { sessions, inventory: { ...inventory, unlinked: packed }, skipped: extras.size - selected.size };
}

/**
 * 先在目标同卷独占临时目录里写出内容库：作品库的一致快照，加上会话历史、作品技能与资料文件；
 * 再压缩成作品包换上目标路径。压缩只读内容库，期间作品继续编辑不影响这次导出。返回包里的会话数。
 */
export async function exportWorkPackage(
  rootDir: string,
  database: Database.Database,
  work: Work,
  file: string,
  include: readonly string[] = []
): Promise<WorkPackageExport> {
  const staging = mkdtempSync(path.join(path.dirname(file), '.chaptale-export-'));
  const content = path.join(staging, 'content.sqlite');
  const partial = path.join(staging, 'package.chaptale');
  try {
    database.prepare('VACUUM INTO ?').run(content);
    const { skills } = packageDirectories(rootDir, work.id);
    const target = new Database(content);
    let result: ReturnType<typeof archiveFiles>;
    try {
      result = target.transaction(() => {
        target.exec(contentSchema);
        archiveSkills(target, skills);
        return archiveFiles(target, rootDir, work.id, include);
      })();
    } finally {
      target.close();
    }
    const summary = await writePackage(partial, content, work, result.inventory);
    renameSync(partial, file);
    return { ...result, work, summary };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

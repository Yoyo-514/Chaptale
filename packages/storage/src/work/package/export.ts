import Database from 'better-sqlite3';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

import type { Work, WorkPackageExport } from '@chaptale/creation/contracts';

import { workDatabaseFile, workDir, workFilesDir } from '../database.ts';
import { contentSchema, writePackage } from './format.ts';

/** 作品包在作品库之外收集的目录：会话历史（本机会话与恢复的只读历史）、作品技能与资料文件。 */
function packageDirectories(rootDir: string, workId: string) {
  const dir = workDir(rootDir, workId);
  return {
    histories: [path.join(dir, 'history'), path.join(rootDir, 'sessions', workId)],
    skills: path.join(dir, 'skills'),
    files: workFilesDir(rootDir, workId)
  };
}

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

export function workPackageModifiedAt(rootDir: string, work: Work): number {
  const { histories, skills, files } = packageDirectories(rootDir, work.id);
  return Math.max(
    work.updatedAt,
    treeModifiedAt(workDatabaseFile(rootDir, work.id)),
    ...histories.map(treeModifiedAt),
    treeModifiedAt(skills),
    treeModifiedAt(files)
  );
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

/** 会话历史及其附件逐个归档，返回归档的会话数。恢复时跳过仍在本机的会话，两个目录里没有同名历史。 */
function archiveSessions(database: Database.Database, dirs: readonly string[]): number {
  const insertSession = database.prepare('INSERT INTO package_sessions VALUES (?, ?)');
  const insertAttachment = database.prepare(
    'INSERT OR IGNORE INTO package_session_attachments (sessionId, attachmentId, fileName, data) VALUES (?, ?, ?, ?)'
  );
  let count = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const item of readdirSync(dir, { withFileTypes: true }))
      if (item.isFile() && item.name.endsWith('.jsonl')) {
        insertSession.run(item.name, readFileSync(path.join(dir, item.name)));
        count++;
      }
    const attachmentsRoot = path.join(dir, 'attachments');
    if (!existsSync(attachmentsRoot)) continue;
    for (const sessionDir of readdirSync(attachmentsRoot, { withFileTypes: true })) {
      if (!sessionDir.isDirectory()) continue;
      const sessionPath = path.join(attachmentsRoot, sessionDir.name);
      for (const attachmentDir of readdirSync(sessionPath, { withFileTypes: true })) {
        if (!attachmentDir.isDirectory()) continue;
        const attachmentPath = path.join(sessionPath, attachmentDir.name);
        for (const file of readdirSync(attachmentPath, { withFileTypes: true })) {
          if (!file.isFile()) continue;
          insertAttachment.run(
            sessionDir.name,
            attachmentDir.name,
            file.name,
            readFileSync(path.join(attachmentPath, file.name))
          );
        }
      }
    }
  }
  return count;
}

function archiveFiles(database: Database.Database, root: string): void {
  if (!existsSync(root)) return;
  const insert = database.prepare('INSERT INTO package_files VALUES (?, ?, ?)');
  for (const entryId of readdirSync(root))
    for (const fileName of readdirSync(path.join(root, entryId)))
      insert.run(entryId, fileName, readFileSync(path.join(root, entryId, fileName)));
}

/**
 * 先在目标同卷独占临时目录里写出内容库：作品库的一致快照，加上会话历史、作品技能与资料文件；
 * 再压缩成作品包换上目标路径。压缩只读内容库，期间作品继续编辑不影响这次导出。返回包里的会话数。
 */
export async function exportWorkPackage(
  rootDir: string,
  database: Database.Database,
  work: Work,
  file: string
): Promise<WorkPackageExport> {
  const staging = mkdtempSync(path.join(path.dirname(file), '.chaptale-export-'));
  const content = path.join(staging, 'content.sqlite');
  const partial = path.join(staging, 'package.chaptale');
  try {
    database.prepare('VACUUM INTO ?').run(content);
    const { histories, skills, files } = packageDirectories(rootDir, work.id);
    const target = new Database(content);
    let sessions: number;
    try {
      target.exec(contentSchema);
      sessions = target.transaction(() => {
        archiveSkills(target, skills);
        archiveFiles(target, files);
        return archiveSessions(target, histories);
      })();
    } finally {
      target.close();
    }
    await writePackage(partial, content, work);
    // 改名直接替换已有文件，换不上时原来的作品包仍在。
    renameSync(partial, file);
    return { sessions };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

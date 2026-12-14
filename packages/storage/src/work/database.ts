import Database from 'better-sqlite3';
import { closeSync, existsSync, mkdirSync, openSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { countDocumentStats } from '@chaptale/creation/text';

import { receiptSchema } from '../commands.ts';
import { prepareSchema, readSchemaVersion, type SchemaPlan } from '../schema.ts';
import { imageGenerationSchema } from './image-generations.ts';
import { recordSchema } from './records.ts';
import { relationSchema } from './relations.ts';
import { searchSchema } from './search.ts';
import { trashSchema } from './trash.ts';

/** 一个作品一个目录：作品库与资料文件条目都放在这里。 */
export function workDir(rootDir: string, workId: string): string {
  return path.join(rootDir, 'works', workId);
}

/** 资料区文件条目的存放目录，也是归属该作品的 Agent 会话的工作目录。 */
export function workFilesDir(rootDir: string, workId: string): string {
  return path.join(workDir(rootDir, workId), 'files');
}

/** 文件条目独占一个子目录，文件保留添加时的原文件名。 */
export function entryFileDir(rootDir: string, workId: string, entryId: string): string {
  return path.join(workFilesDir(rootDir, workId), entryId);
}

export function workDatabaseFile(rootDir: string, workId: string): string {
  return path.join(workDir(rootDir, workId), 'work.sqlite');
}

export class MissingWorkDatabaseError extends Error {}

export function workDatabaseError(cause: unknown): Error {
  if (cause instanceof Error && 'code' in cause && (cause.code === 'SQLITE_NOTADB' || cause.code === 'SQLITE_CORRUPT'))
    return new Error('作品数据库损坏，请找回原文件或从备份恢复', { cause });
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** 旧版空作品和意外丢库在磁盘上可能完全相同，只有作者确认后才能补建。 */
export function createWorkDatabase(rootDir: string, workId: string): () => void {
  const file = workDatabaseFile(rootDir, workId);
  const dir = workDir(rootDir, workId);
  const created = mkdirSync(dir, { recursive: true });
  if (['-journal', '-wal', '-shm'].some(suffix => existsSync(file + suffix)))
    throw new Error('作品目录里仍有数据库日志，请先找回原作品库或从备份恢复');
  // 独占创建，确认期间找回的原库不能被截断。撤回时只移除本次创建的文件和空目录。
  try {
    closeSync(openSync(file, 'wx'));
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST')
      throw new Error('已有作品数据库，请重新打开作品', { cause });
    throw cause;
  }
  const undo = () => {
    unlinkSync(file);
    if (created) rmdirSync(dir);
  };
  try {
    const database = new Database(file, { fileMustExist: true });
    try {
      prepareSchema(database, file, workSchema);
    } finally {
      database.close();
    }
    return undo;
  } catch (cause) {
    undo();
    throw cause;
  }
}

/** 未登记版本的历史作品也有表结构。空文件只能报告异常，不能交给建库逻辑。 */
export function existingWorkFile(rootDir: string, workId: string): string {
  const file = workDatabaseFile(rootDir, workId);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) throw new MissingWorkDatabaseError('找不到作品数据库 work.sqlite');
  if (!stat.size) throw new Error('作品数据库为空，请找回原文件或从备份恢复');
  return file;
}

export function readWorkFile<T>(file: string, read: (db: Database.Database) => T): T {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return read(database);
  } finally {
    database.close();
  }
}

/** 作品列表和中断恢复按同一规则只读检查作品库，不在确认前执行迁移。 */
export function latestWorkUpdate(db: Database.Database): number | null {
  const version = readSchemaVersion(db, workSchema);
  const query =
    version >= 2
      ? 'SELECT max(updatedAt) AS updatedAt FROM (SELECT updatedAt FROM entries UNION ALL SELECT updatedAt FROM work_settings)'
      : 'SELECT max(updatedAt) AS updatedAt FROM entries';
  const { updatedAt } = db.prepare(query).get() as { updatedAt: number | null };
  return updatedAt;
}

export function openWorkDatabase(rootDir: string, workId: string): Database.Database {
  const file = existingWorkFile(rootDir, workId);
  const database = new Database(file, { fileMustExist: true });
  try {
    database.pragma('foreign_keys = ON');
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get())
      throw new Error('作品数据库缺少表结构，请从备份恢复');
    prepareSchema(database, file, workSchema);
  } catch (error) {
    database.close();
    throw workDatabaseError(error);
  }
  return database;
}

/** 作品库结构；作品包与本机作品目录共用。 */
export const workSchema: SchemaPlan = {
  label: '作品库',
  create(database) {
    database.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      parentId TEXT REFERENCES entries(id),
      section TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      position INTEGER NOT NULL,
      format TEXT,
      fileName TEXT,
      content TEXT,
      wordCount INTEGER NOT NULL,
      revisionId TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS entries_parent ON entries(section, parentId, position);
    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT PRIMARY KEY,
      entryId TEXT NOT NULL REFERENCES entries(id),
      parentRevisionId TEXT,
      source TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS resource_attributes (
      entryId TEXT PRIMARY KEY REFERENCES entries(id),
      type TEXT NOT NULL,
      aliases TEXT NOT NULL,
      tags TEXT NOT NULL,
      cover TEXT
    ) STRICT;
  `);
    database.exec(searchSchema);
    database.exec(recordSchema);
    database.exec(relationSchema);
    database.exec(trashSchema);
    database.exec(receiptSchema);
  },
  migrations: [
    database => {
      database.exec(`
        CREATE TABLE work_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          writingGuidelines TEXT NOT NULL,
          updatedAt INTEGER NOT NULL
        ) STRICT;
      `);
    },
    database => {
      database.exec(imageGenerationSchema);
    },
    database => {
      database.exec('ALTER TABLE entries ADD COLUMN charCount INTEGER NOT NULL DEFAULT 0;');
      const rows = database.prepare("SELECT id, format, content FROM entries WHERE kind = 'document'").all() as {
        id: string;
        format: 'txt' | 'markdown' | null;
        content: string | null;
      }[];
      const update = database.prepare('UPDATE entries SET wordCount = ?, charCount = ? WHERE id = ?');
      for (const row of rows) {
        const stats = countDocumentStats(row.content ?? '', row.format ?? 'txt');
        update.run(stats.words, stats.characters, row.id);
      }
    }
  ]
};

import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { countDocumentStats } from '@chaptale/creation/text';

import { receiptSchema } from '../commands.ts';
import { prepareSchema, type SchemaPlan } from '../schema.ts';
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

export function openWorkDatabase(rootDir: string, workId: string): Database.Database {
  mkdirSync(workDir(rootDir, workId), { recursive: true });
  const file = workDatabaseFile(rootDir, workId);
  const database = new Database(file);
  try {
    database.pragma('foreign_keys = ON');
    prepareSchema(database, file, workSchema);
  } catch (error) {
    database.close();
    throw error;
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

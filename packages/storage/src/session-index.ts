import Database from 'better-sqlite3';
import { rmSync } from 'node:fs';
import path from 'node:path';

import type {
  IndexedSessionFile,
  IndexedSessionMessage,
  SessionIndexRepository,
  SessionMessageHit
} from '@chaptale/creation';

/** 结构变了直接删掉重建：索引只是会话历史的派生数据。 */
const indexVersion = 3;

/**
 * 不存文字：命中后按 offset、length 回历史文件读出那一行。
 * 保留附加符号原样（remove_diacritics 0），与界面高亮的字面包含一致。
 */
const schema = `
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    tailOffset INTEGER NOT NULL,
    tailHash TEXT NOT NULL,
    modified INTEGER NOT NULL,
    lastEntryId TEXT,
    hasBranches INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    fileId INTEGER NOT NULL REFERENCES files(id),
    entryId TEXT NOT NULL,
    role TEXT NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX messages_file ON messages(fileId, offset);
  CREATE VIRTUAL TABLE message_search USING fts5(
    text, selection, meta, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
  );
`;

/** 标点、空白处的占位词，关键词不会跨过它匹配；取自 Unicode 私用区，FTS5 把它当作一个词。 */
const boundary = '\uE000';
const separators = /[^\p{L}\p{N}\p{M}]+/gu;

/** 汉字逐字成词，其余按词；关键词由连续的字母数字组成，所以任何分隔都隔断匹配，结果等同于字面包含。 */
function indexed(text: string): string {
  return text.replace(separators, ` ${boundary} `).replace(/\p{Script=Han}/gu, ' $& ');
}

function open(file: string): Database.Database {
  let database = new Database(file);
  if (database.pragma('user_version', { simple: true }) === indexVersion) return database;
  if (database.prepare('SELECT 1 FROM sqlite_schema').get()) {
    database.close();
    rmSync(file);
    database = new Database(file);
  }
  database.transaction(() => {
    database.exec(schema);
    database.pragma(`user_version = ${indexVersion}`);
  })();
  return database;
}

export class SqliteSessionIndex implements SessionIndexRepository {
  private readonly database: Database.Database;

  constructor(database: Database.Database) {
    this.database = database;
  }

  close(): void {
    this.database.close();
  }

  files(): IndexedSessionFile[] {
    const rows = this.database
      .prepare('SELECT path, size, tailOffset, tailHash, modified, lastEntryId, hasBranches FROM files')
      .all() as (Omit<IndexedSessionFile, 'hasBranches'> & { hasBranches: number })[];
    return rows.map(row => ({ ...row, hasBranches: Boolean(row.hasBranches) }));
  }

  append(file: IndexedSessionFile, messages: readonly IndexedSessionMessage[], reset: boolean): void {
    const { database } = this;
    database.transaction(() => {
      const { id } = database
        .prepare(
          `INSERT INTO files (path, size, tailOffset, tailHash, modified, lastEntryId, hasBranches)
           VALUES (@path, @size, @tailOffset, @tailHash, @modified, @lastEntryId, @hasBranches)
           ON CONFLICT (path) DO UPDATE SET size = excluded.size, tailOffset = excluded.tailOffset,
             tailHash = excluded.tailHash, modified = excluded.modified,
             lastEntryId = excluded.lastEntryId, hasBranches = excluded.hasBranches
           RETURNING id`
        )
        .get({ ...file, hasBranches: Number(file.hasBranches) }) as { id: number };
      if (reset) this.removeMessages(id);
      const insert = database.prepare(
        'INSERT INTO messages (fileId, entryId, role, offset, length) VALUES (?, ?, ?, ?, ?)'
      );
      const index = database.prepare('INSERT INTO message_search (rowid, text, selection, meta) VALUES (?, ?, ?, ?)');
      for (const message of messages) {
        const { lastInsertRowid } = insert.run(id, message.entryId, message.role, message.offset, message.length);
        index.run(lastInsertRowid, indexed(message.text), indexed(message.selection), indexed(message.meta ?? ''));
      }
    })();
  }

  forget(paths: readonly string[]): void {
    const { database } = this;
    database.transaction(() => {
      for (const file of paths) {
        const row = database.prepare('SELECT id FROM files WHERE path = ?').get(file) as { id: number } | undefined;
        if (!row) continue;
        this.removeMessages(row.id);
        database.prepare('DELETE FROM files WHERE id = ?').run(row.id);
      }
    })();
  }

  search(
    terms: readonly string[],
    paths: readonly string[],
    limit: number
  ): { counts: Map<string, number>; hits: SessionMessageHit[] } {
    const { database } = this;
    // 每个关键词是一个短语，最后一个词按开头匹配；关键词里没有标点，不会被解释成 MATCH 运算符。
    const query = terms.map(term => `"${indexed(term)}"*`).join(' AND ');
    return database.transaction(() => {
      database.exec('CREATE TEMP TABLE IF NOT EXISTS search_paths (path TEXT PRIMARY KEY, ord INTEGER NOT NULL)');
      const insert = database.prepare('INSERT INTO temp.search_paths (path, ord) VALUES (?, ?)');
      paths.forEach((file, ord) => insert.run(file, ord));
      const matched = `
        FROM message_search s
        JOIN messages m ON m.id = s.rowid
        JOIN files f ON f.id = m.fileId
        JOIN temp.search_paths p ON p.path = f.path
        WHERE message_search MATCH ?`;
      const counts = database.prepare(`SELECT f.path, COUNT(*) AS count ${matched} GROUP BY f.path`).all(query) as {
        path: string;
        count: number;
      }[];
      const hits = database
        .prepare(`SELECT f.path, m.entryId, m.role, m.offset, m.length ${matched} ORDER BY p.ord, m.offset LIMIT ?`)
        .all(query, limit) as SessionMessageHit[];
      database.exec('DELETE FROM temp.search_paths');
      return { counts: new Map(counts.map(row => [row.path, row.count])), hits };
    })();
  }

  private removeMessages(fileId: number): void {
    this.database
      .prepare('DELETE FROM message_search WHERE rowid IN (SELECT id FROM messages WHERE fileId = ?)')
      .run(fileId);
    this.database.prepare('DELETE FROM messages WHERE fileId = ?').run(fileId);
  }
}

/** 数据目录下的 session-index.sqlite；结构版本不符时删掉重建。 */
export function openSessionIndex(rootDir: string): SqliteSessionIndex {
  return new SqliteSessionIndex(open(path.join(rootDir, 'session-index.sqlite')));
}

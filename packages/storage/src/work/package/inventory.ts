import type Database from 'better-sqlite3';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { locateAttachmentsBlock, type WorkFileInventory, type WorkPackageFile } from '@chaptale/creation/contracts';

import { workDir, workFilesDir } from '../database.ts';

export function resource(entryId: string, name: string): WorkPackageFile {
  return { kind: 'resource', key: `files/${entryId}/${name}`, name };
}
export function attachment(sessionId: string, attachmentId: string, name: string): WorkPackageFile {
  return { kind: 'attachment', key: `attachments/${sessionId}/${attachmentId}/${name}`, name };
}

type SessionRow = { name: string; data: Buffer };
type Reference = { id: string; name: string };

/** 逐行看所有分支，既不导入 SDK 也不打开或修复会话。损坏时保留能识别的引用和该会话全部附件。 */
function sessionFiles({ name, data }: SessionRow) {
  const references: Reference[] = [];
  let id: string | undefined;
  let damaged = false;
  let start = 0;
  while (start < data.length) {
    const end = data.indexOf(10, start);
    const line = data.toString('utf8', start, end === -1 ? data.length : end).trim();
    const header = start === 0;
    start = end === -1 ? data.length : end + 1;
    if (!line) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      damaged = true;
      continue;
    }
    if (header && item?.type === 'session' && typeof item.id === 'string') id = item.id;
    if (typeof item?.type !== 'string') damaged = true;
    if (item?.type !== 'message') continue;
    const message = item.message;
    if (typeof message?.role !== 'string') {
      damaged = true;
      continue;
    }
    if (message.role === 'user') {
      const blocks = typeof message.content === 'string' ? [{ text: message.content }] : message.content;
      if (!Array.isArray(blocks)) {
        damaged = true;
        continue;
      }
      for (const block of blocks) {
        if (typeof block?.text !== 'string') continue;
        const found = locateAttachmentsBlock<Reference>(block.text);
        if (found) references.push(...found.attachments);
      }
    } else if (message.role === 'toolResult' && Array.isArray(message.details?.generatedImages)) {
      for (const image of message.details.generatedImages)
        references.push({ id: image?.attachmentId, name: image?.fileName });
    }
  }
  const valid = references.filter(ref => typeof ref?.id === 'string' && typeof ref.name === 'string');
  return { id, name, references: valid, damaged: damaged || !id || valid.length !== references.length };
}

/** 快照与旧包使用同一套关联规则。文件键只用于比对，绝不拿清单传入的路径读取磁盘。 */
class PackageInventory {
  private readonly expected = new Map<string, WorkPackageFile>();
  private readonly damagedSessions = new Set<string>();
  private readonly damaged: string[] = [];
  private readonly unlinked: WorkPackageFile[] = [];

  constructor(database: Database.Database) {
    const files = database
      .prepare(`SELECT id, fileName, EXISTS(SELECT 1 FROM trash WHERE entryId=entries.id) AS trashed
      FROM entries WHERE kind='file' ORDER BY id`)
      .iterate() as Iterable<{ id: string; fileName: string; trashed: number }>;
    for (const row of files) {
      const file = resource(row.id, row.fileName);
      if (row.trashed) file.trashed = true;
      this.expected.set(file.key, file);
    }
  }

  session(session: ReturnType<typeof sessionFiles>) {
    if (session.damaged) {
      this.damaged.push(session.name);
      if (session.id) this.damagedSessions.add(session.id);
    }
    if (!session.id) return;
    for (const ref of session.references) {
      const file = attachment(session.id, ref.id, ref.name);
      this.expected.set(file.key, file);
    }
  }

  match(file: WorkPackageFile): boolean {
    if (this.expected.delete(file.key)) return true;
    if (file.kind === 'attachment') {
      const sessionId = file.key.split('/')[1]!;
      if (this.damagedSessions.has(sessionId) || this.damaged.some(name => name.endsWith(`_${sessionId}.jsonl`)))
        return true;
    }
    this.unlinked.push(file);
    return false;
  }

  result(): WorkFileInventory {
    return { missing: [...this.expected.values()], damaged: this.damaged, unlinked: this.unlinked };
  }
}

export function packageDirectories(rootDir: string, workId: string) {
  const dir = workDir(rootDir, workId);
  return {
    histories: [path.join(dir, 'history'), path.join(rootDir, 'sessions', workId)],
    files: workFilesDir(rootDir, workId),
    skills: path.join(dir, 'skills')
  };
}

export interface DiskFile {
  file: WorkPackageFile;
  path: string;
  parts: string[];
}

function* walk(root: string, parts: string[] = []): Generator<DiskFile> {
  const dir = path.join(root, ...parts);
  if (!parts.length && !statSync(dir, { throwIfNoEntry: false })) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = [...parts, entry.name];
    if (entry.isDirectory()) yield* walk(root, next);
    else if (entry.isFile()) {
      const file = resource(parts.join('/'), entry.name);
      yield { file, path: path.join(dir, entry.name), parts: next };
    }
  }
}

/** 轮询时仅复用未改动 JSONL 的引用清单。每轮替换索引，已删除的历史随之释放。 */
export type HistoryIndex = Map<string, { stamp: string; session: ReturnType<typeof sessionFiles> }>;

/** 读取历史时立即交给归档方，避免同时持有全部 JSONL 和图片。 */
export function scanFiles(
  rootDir: string,
  workId: string,
  database: Database.Database,
  archive?: (row: SessionRow) => void,
  poll?: { previous: HistoryIndex; next: HistoryIndex; stamps: string[] }
) {
  const { histories, files } = packageDirectories(rootDir, workId);
  const inventory = new PackageInventory(database);
  let historyTime = 0;
  const actual = new Map<string, DiskFile>();
  for (const dir of histories) {
    if (!statSync(dir, { throwIfNoEntry: false })) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry.name);
      if (poll) {
        const stat = statSync(file);
        const stamp = entry.name + ':' + stat.size + ':' + stat.mtimeMs + ':' + stat.ctimeMs;
        poll.stamps.push(stamp);
        historyTime = Math.max(historyTime, stat.mtimeMs);
        const known = poll.previous.get(file);
        const record =
          known?.stamp === stamp
            ? known
            : { stamp, session: sessionFiles({ name: entry.name, data: readFileSync(file) }) };
        inventory.session(record.session);
        poll.next.set(file, record);
      } else {
        const row = { name: entry.name, data: readFileSync(file) };
        inventory.session(sessionFiles(row));
        archive?.(row);
      }
    }
    for (const item of walk(path.join(dir, 'attachments'))) {
      const [sessionId, attachmentId, ...rest] = item.parts;
      if (!sessionId || !attachmentId || !rest.length) continue;
      item.file = attachment(sessionId, attachmentId, rest.join('/'));
      actual.set(item.file.key, item);
    }
  }
  for (const item of walk(files)) actual.set(item.file.key, item);
  const registered = new Set<string>();
  for (const item of actual.values()) {
    if (inventory.match(item.file)) registered.add(item.file.key);
    else item.file.size = statSync(item.path).size;
  }
  return { inventory: inventory.result(), actual, registered, historyTime };
}

/** 格式 3–5 的历史作品包可能没有清单，按包里的快照与附件表核对，避免读取大 BLOB。 */
export function packagedFiles(db: Database.Database): WorkFileInventory {
  const files = new PackageInventory(db);
  for (const row of db.prepare('SELECT name,data FROM package_sessions').iterate() as Iterable<SessionRow>)
    files.session(sessionFiles(row));
  for (const row of db
    .prepare('SELECT entryId,fileName,length(data) AS size FROM package_files')
    .iterate() as Iterable<{ entryId: string; fileName: string; size: number }>) {
    files.match({ ...resource(row.entryId, row.fileName), size: row.size });
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='package_session_attachments'").get()) {
    for (const row of db
      .prepare('SELECT sessionId,attachmentId,fileName,length(data) AS size FROM package_session_attachments')
      .iterate() as Iterable<{ sessionId: string; attachmentId: string; fileName: string; size: number }>) {
      files.match({ ...attachment(row.sessionId, row.attachmentId, row.fileName), size: row.size });
    }
  }
  return files.result();
}

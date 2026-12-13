import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { registerImportedFiles } from '@chaptale/creation';
import type {
  Work,
  WorkPackageSource,
  WorkSnapshot,
  WorkFileSelection,
  WorkPackageFile
} from '@chaptale/creation/contracts';

import { prepareSchema } from '../../schema.ts';
import { workDatabaseFile, workDir, workSchema } from '../database.ts';
import { SqliteWorkRepository } from '../repository.ts';
import { extractContent, readWorkPackage } from './format.ts';
import { packagedFiles, resource, attachment, type scanFiles } from './inventory.ts';

export async function inspectWorkPackage(file: string) {
  const header = readWorkPackage(file);
  if (header.inventory) return { ...header, inventory: header.inventory };
  const dir = mkdtempSync(path.join(tmpdir(), 'chaptale-inspect-'));
  try {
    const target = path.join(dir, 'content.sqlite');
    const source = await extractContent(file, target);
    if (source.version !== header.source.version || source.workId !== header.source.workId)
      throw new Error('作品包已变化，请重新选择');
    const db = new Database(target, { readonly: true });
    try {
      return { ...header, inventory: packagedFiles(db) };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 覆盖导入前的作品目录：`<workId>.before-import-<时间>`，目录内 work.json 记录当时的作品信息。 */
const snapshotMarker = '.before-import-';
const snapshotWorkFile = 'work.json';

function stagingDir(rootDir: string, workId: string): string {
  return `${workDir(rootDir, workId)}.importing`;
}

function isSafeSegment(value: string): boolean {
  return Boolean(value) && value !== '.' && value !== '..' && path.basename(value) === value && !/[\\/:]/.test(value);
}

/** 从 JSONL 首行头记录提取会话 ID；无法识别时返回 undefined。 */
function sessionHeaderId(data: Buffer): string | undefined {
  const newline = data.indexOf(0x0a);
  const firstLine = (newline === -1 ? data : data.subarray(0, newline)).toString('utf8').trim();
  if (!firstLine) return undefined;
  try {
    const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
    return parsed.type === 'session' && typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/** 在作品目录旁展开作品包：内容库留作作品库，写出资料文件、会话历史与技能后升级结构；换上目录由 installStagedWork 完成。 */
export async function stageWorkPackage(
  rootDir: string,
  packagePath: string,
  workId: string,
  selection: WorkFileSelection | undefined,
  readLocal: () => ReturnType<typeof scanFiles>
): Promise<WorkPackageSource> {
  const staging = stagingDir(rootDir, workId);
  rmSync(staging, { recursive: true, force: true });
  try {
    mkdirSync(staging, { recursive: true });
    const stagedFile = path.join(staging, path.basename(workDatabaseFile(rootDir, workId)));
    const source = await extractContent(packagePath, stagedFile);
    const staged = new Database(stagedFile);
    try {
      const inventory = packagedFiles(staged);
      const extras = new Set(inventory.unlinked.map(item => item.key));
      const chosen = new Set(selection?.include);
      const imported: { id: string; file: WorkPackageFile }[] = [];
      function destination(file: WorkPackageFile, id: string) {
        if (!isSafeSegment(file.name) || !isSafeSegment(id)) throw new Error('作品包内容无效：文件路径不合法');
        const dir = path.join(staging, 'files', id);
        mkdirSync(dir, { recursive: true });
        return path.join(dir, file.name);
      }
      function addExtra(file: WorkPackageFile) {
        const id = randomUUID();
        imported.push({ id, file });
        return destination(file, id);
      }
      function handleExtra(file: WorkPackageFile, data: Buffer) {
        if (!extras.has(file.key)) return false;
        if (chosen.delete(file.key)) writeFileSync(addExtra(file), data);
        return true;
      }
      for (const row of staged.prepare('SELECT entryId, fileName, data FROM package_files').iterate() as Iterable<{
        entryId: string;
        fileName: string;
        data: Buffer;
      }>) {
        // 包来自外部文件，文件名只能落在该条目自己的目录内。
        if (!isSafeSegment(row.entryId) || !isSafeSegment(row.fileName))
          throw new Error('作品包内容无效：文件路径不合法');
        const file = resource(row.entryId, row.fileName);
        if (!handleExtra(file, row.data)) writeFileSync(destination(file, row.entryId), row.data);
      }
      const skippedSessions = new Set<string>();
      for (const row of staged.prepare('SELECT name, data FROM package_sessions').iterate() as Iterable<{
        name: string;
        data: Buffer;
      }>) {
        if (!row.name.endsWith('.jsonl') || /[\\/:]/.test(row.name)) throw new Error('作品包内容无效：历史名称不合法');
        // 本机会话只追加，已经包含备份时刻的全部记录；同名副本不再恢复。
        if (existsSync(path.join(rootDir, 'sessions', workId, row.name))) {
          const id = sessionHeaderId(row.data);
          if (id) skippedSessions.add(id);
          continue;
        }
        const dir = path.join(staging, 'history');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, row.name), row.data);
      }
      const hasSessionAttachments = Boolean(
        staged
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'package_session_attachments'")
          .get()
      );
      if (hasSessionAttachments) {
        for (const row of staged
          .prepare('SELECT sessionId, attachmentId, fileName, data FROM package_session_attachments')
          .iterate() as Iterable<{
          sessionId: string;
          attachmentId: string;
          fileName: string;
          data: Buffer;
        }>) {
          if (!isSafeSegment(row.sessionId) || !isSafeSegment(row.attachmentId) || !isSafeSegment(row.fileName))
            throw new Error('作品包内容无效：会话附件路径不合法');
          if (handleExtra(attachment(row.sessionId, row.attachmentId, row.fileName), row.data)) continue;
          if (skippedSessions.has(row.sessionId)) continue;
          const dir = path.join(staging, 'history', 'attachments', row.sessionId, row.attachmentId);
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, row.fileName), row.data);
        }
      }
      if (chosen.size) throw new Error('作品包中的未关联文件已变化，请重新选择');
      if (selection && (selection.local.length || selection.reuse.length)) {
        const { actual, registered } = readLocal();
        const missing = new Set(inventory.missing.filter(item => item.kind === 'resource').map(item => item.key));
        for (const key of selection.reuse) {
          const local = actual.get(key);
          if (!local || !registered.has(key) || !missing.has(key))
            throw new Error('本机可沿用的文件已变化，请重新选择');
          copyFileSync(local.path, destination(local.file, local.parts[0]!));
        }
        for (const key of selection.local) {
          const local = actual.get(key);
          if (!local || registered.has(key)) throw new Error('本机未关联文件已变化，请重新选择');
          copyFileSync(local.path, addExtra(local.file));
        }
      }
      for (const skill of staged.prepare('SELECT path, data FROM package_skills').iterate() as Iterable<{
        path: string;
        data: Buffer;
      }>) {
        const parts = skill.path.split('/');
        if (parts.some(part => !part || part.includes('\\') || part.includes(':') || /[. ]$/.test(part)))
          throw new Error('作品包内容无效：技能路径不合法');
        const filePath = path.join(staging, 'skills', ...parts);
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, skill.data);
      }
      staged.exec(
        'DROP TABLE package_sessions; DROP TABLE IF EXISTS package_session_attachments; DROP TABLE package_skills; DROP TABLE package_files; VACUUM'
      );
      staged.pragma('foreign_keys = ON');
      prepareSchema(staged, stagedFile, workSchema);
      const work = new SqliteWorkRepository(rootDir, workId, () => staged);
      staged.transaction(() => registerImportedFiles(work, imported))();
      return source;
    } finally {
      staged.close();
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function discardStagedWork(rootDir: string, workId: string): void {
  rmSync(stagingDir(rootDir, workId), { recursive: true, force: true });
}

/**
 * 换上已展开的作品包。previous 不为空时原作品目录改名为导入前快照并记下当时的作品信息。
 * 返回撤销函数：作品库提交失败时换回原目录，展开的内容随之丢弃（作品包文件仍在）。
 */
export function installStagedWork(rootDir: string, workId: string, previous: Work | null): () => void {
  const target = workDir(rootDir, workId);
  const staging = stagingDir(rootDir, workId);
  if (!previous || !existsSync(target)) {
    renameSync(staging, target);
    return () => rmSync(target, { recursive: true, force: true });
  }
  const snapshot = `${target}${snapshotMarker}${Date.now()}`;
  renameSync(target, snapshot);
  try {
    writeFileSync(path.join(snapshot, snapshotWorkFile), JSON.stringify(previous));
    renameSync(staging, target);
  } catch (error) {
    rmSync(path.join(snapshot, snapshotWorkFile), { force: true });
    renameSync(snapshot, target);
    throw error;
  }
  return () => {
    rmSync(target, { recursive: true, force: true });
    rmSync(path.join(snapshot, snapshotWorkFile), { force: true });
    renameSync(snapshot, target);
  };
}

/** 作品的导入前快照，最新在前。 */
export function workSnapshotDirs(rootDir: string, workId: string): string[] {
  const works = path.join(rootDir, 'works');
  const prefix = `${workId}${snapshotMarker}`;
  return readdirSync(works)
    .filter(name => name.startsWith(prefix))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
    .map(name => path.join(works, name));
}

/** 每部作品最新一份导入前快照。 */
export function listWorkSnapshots(rootDir: string): WorkSnapshot[] {
  const latest = new Map<string, number>();
  for (const name of readdirSync(path.join(rootDir, 'works'))) {
    const at = name.indexOf(snapshotMarker);
    if (at < 0) continue;
    const workId = name.slice(0, at);
    const createdAt = Number(name.slice(at + snapshotMarker.length));
    if (createdAt > (latest.get(workId) ?? 0)) latest.set(workId, createdAt);
  }
  return [...latest].map(([workId, createdAt]) => ({ workId, createdAt }));
}

export function readWorkSnapshot(rootDir: string, workId: string): Work {
  const snapshot = workSnapshotDirs(rootDir, workId)[0];
  if (!snapshot) throw new Error('这部作品没有导入前的内容');
  return JSON.parse(readFileSync(path.join(snapshot, snapshotWorkFile), 'utf8')) as Work;
}

/** 换回最新的导入前快照；当前目录改名后返回，由平台移入系统回收站。返回撤销函数供作品库提交失败时换回。 */
export function restoreWorkSnapshot(rootDir: string, workId: string): { replaced: string; undo: () => void } {
  const snapshot = workSnapshotDirs(rootDir, workId)[0];
  if (!snapshot) throw new Error('这部作品没有导入前的内容');
  const target = workDir(rootDir, workId);
  const replaced = `${target}.replaced-${Date.now()}`;
  const work = readFileSync(path.join(snapshot, snapshotWorkFile));
  renameSync(target, replaced);
  try {
    renameSync(snapshot, target);
    rmSync(path.join(target, snapshotWorkFile));
  } catch (error) {
    if (existsSync(target) && !existsSync(snapshot)) renameSync(target, snapshot);
    renameSync(replaced, target);
    throw error;
  }
  return {
    replaced,
    undo: () => {
      writeFileSync(path.join(target, snapshotWorkFile), work);
      renameSync(target, snapshot);
      renameSync(replaced, target);
    }
  };
}

import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';

import type { CommandCommit, CommitEffect, CommitResult, CreationRepository } from '@chaptale/creation';
import type {
  CreationChanges,
  CreationCursor,
  CreationSnapshot,
  LibraryWork,
  Work,
  WorkBackupSource,
  WorkPackageExport,
  WorkFileSelection,
  WorkSnapshot
} from '@chaptale/creation/contracts';

import { commitCommand, readChanges, readCursor } from './commands.ts';
import { openLibrary } from './library/database.ts';
import { SqliteLibraryRepository } from './library/repository.ts';
import { readSchemaVersion } from './schema.ts';
import { openSessionIndex, type SqliteSessionIndex } from './session-index.ts';
import {
  createWorkDatabase,
  existingWorkFile,
  MissingWorkDatabaseError,
  openWorkDatabase,
  workDatabaseError,
  workDir,
  workSchema
} from './work/database.ts';
import { exportWorkPackage, workBackupSource, inspectWorkFiles } from './work/package/export.ts';
import { readWorkPackage } from './work/package/format.ts';
import {
  inspectWorkPackage,
  discardStagedWork,
  installStagedWork,
  listWorkSnapshots,
  readWorkSnapshot,
  restoreWorkSnapshot,
  stageWorkPackage,
  workSnapshotDirs
} from './work/package/import.ts';
import type { HistoryIndex } from './work/package/inventory.ts';
import { scanFiles } from './work/package/inventory.ts';
import { SqliteWorkRepository } from './work/repository.ts';

export async function openCreationStorage(options: { rootDir: string }): Promise<CreationRepository> {
  return new SqliteCreationRepository(options.rootDir, await openLibrary(options.rootDir));
}

/** 组装本机库与作品库；同一时间只保持当前作品的一个作品库连接。 */
class SqliteCreationRepository implements CreationRepository {
  readonly library: SqliteLibraryRepository;
  readonly sessionIndex: SqliteSessionIndex;
  private readonly rootDir: string;
  private readonly libraryDatabase: Database.Database;
  private current?: { id: string; database: Database.Database };
  private histories: HistoryIndex = new Map();

  constructor(rootDir: string, libraryDatabase: Database.Database) {
    this.rootDir = rootDir;
    this.libraryDatabase = libraryDatabase;
    this.library = new SqliteLibraryRepository(libraryDatabase, work => this.inspectWork(work));
    this.sessionIndex = openSessionIndex(rootDir);
  }

  createWorkDatabase(workId: string): () => void {
    if (this.current?.id === workId) throw new Error('作品库已打开，请刷新作品列表');
    return createWorkDatabase(this.rootDir, workId);
  }

  work(workId: string): SqliteWorkRepository {
    return new SqliteWorkRepository(this.rootDir, workId, () => this.useWork(workId));
  }

  command<T extends CommitResult>(
    workId: string | null,
    commandId: string,
    parameters: readonly unknown[],
    effect: CommitEffect,
    apply: () => T
  ): CommandCommit<T> {
    return commitCommand(this.database(workId), workId, commandId, parameters, effect, apply);
  }

  snapshot(workId: string | null): CreationSnapshot {
    const database = this.database(workId);
    return database.transaction((): CreationSnapshot => {
      const cursor = readCursor(database, workId);
      return workId === null
        ? { kind: 'library', cursor, works: this.library.listWorks() }
        : {
            kind: 'work',
            workId,
            cursor,
            writingGuidelines: this.work(workId).readWritingGuidelines(),
            entries: this.work(workId).listEntries(),
            records: this.work(workId).listRecords(),
            relations: this.work(workId).listRelations()
          };
    })();
  }

  readChanges(cursor: CreationCursor, limit: number): CreationChanges {
    return readChanges(this.database(cursor.workId), cursor, limit);
  }

  releaseWork(workId: string): string[] {
    if (this.current?.id === workId) {
      this.current.database.close();
      this.current = undefined;
    }
    const dir = workDir(this.rootDir, workId);
    return [...(existsSync(dir) ? [dir] : []), ...workSnapshotDirs(this.rootDir, workId)];
  }

  inspectWorkFiles(workId: string) {
    return inspectWorkFiles(this.rootDir, workId, this.useWork(workId));
  }

  async inspectWorkPackage(file: string) {
    const info = await inspectWorkPackage(file);
    const local = this.library.registeredWork(info.work.id);
    if (!local || this.inspectWork(local).issue) return info;
    const scanned = scanFiles(this.rootDir, local.id, this.useWork(local.id));
    const reusable = info.inventory.missing
      .filter(item => item.kind === 'resource' && scanned.registered.has(item.key))
      .map(item => item.key);
    return { ...info, localUnlinked: scanned.inventory.unlinked, reusable };
  }

  async exportWorkPackage(workId: string, file: string, include?: string[]): Promise<WorkPackageExport> {
    const work = this.library.registeredWork(workId);
    if (!work) throw new Error('作品不存在');
    try {
      const database = this.useWork(workId);
      const updated = this.withLatestUpdate(work);
      return await exportWorkPackage(this.rootDir, database, updated, file, include);
    } catch (cause) {
      throw new Error(`《${work.title}》：${workDatabaseError(cause).message}`, { cause });
    }
  }

  listWorkBackupSources(): WorkBackupSource[] {
    const previous = this.histories;
    this.histories = new Map();
    return this.library.listWorks().map(work => {
      const workId = work.id;
      if (work.issue) return { workId, error: `《${work.title}》：${work.issue.message}` };
      try {
        return this.readWorkDatabase(workId, db => workBackupSource(this.rootDir, work, db, previous, this.histories));
      } catch (cause) {
        return { workId, error: `《${work.title}》：${cause instanceof Error ? cause.message : String(cause)}` };
      }
    });
  }

  readWorkPackage(file: string) {
    return readWorkPackage(file);
  }

  stageWorkPackage(file: string, workId: string, selection?: WorkFileSelection) {
    return stageWorkPackage(this.rootDir, file, workId, selection, () =>
      scanFiles(this.rootDir, workId, this.useWork(workId))
    );
  }

  discardStagedWork(workId: string): void {
    discardStagedWork(this.rootDir, workId);
  }

  installStagedWork(workId: string, previous: Work | null): () => void {
    this.releaseWork(workId);
    return installStagedWork(this.rootDir, workId, previous);
  }

  pruneWorkSnapshots(workId: string): string[] {
    return workSnapshotDirs(this.rootDir, workId).slice(1);
  }

  listWorkSnapshots(): WorkSnapshot[] {
    return listWorkSnapshots(this.rootDir);
  }

  readWorkSnapshot(workId: string): Work {
    return readWorkSnapshot(this.rootDir, workId);
  }

  restoreWorkSnapshot(workId: string): { replaced: string; undo: () => void } {
    this.releaseWork(workId);
    return restoreWorkSnapshot(this.rootDir, workId);
  }

  close(): void {
    this.current?.database.close();
    this.sessionIndex.close();
    this.libraryDatabase.close();
  }

  private database(workId: string | null): Database.Database {
    return workId === null ? this.libraryDatabase : this.useWork(workId);
  }

  private useWork(workId: string): Database.Database {
    if (this.current?.id === workId) return this.current.database;
    if (!this.libraryDatabase.prepare('SELECT id FROM works WHERE id = ?').get(workId)) throw new Error('作品不存在');
    const database = openWorkDatabase(this.rootDir, workId);
    this.current?.database.close();
    this.current = { id: workId, database };
    return database;
  }

  private inspectWork(work: Work): LibraryWork {
    try {
      return this.withLatestUpdate(work);
    } catch (cause) {
      const kind = cause instanceof MissingWorkDatabaseError ? 'missing' : 'unavailable';
      return { ...work, issue: { kind, message: workDatabaseError(cause).message } };
    }
  }

  /** 当前作品沿用已有连接，其他作品临时只读打开，不替换当前连接或执行迁移。 */
  private withLatestUpdate(work: Work): Work {
    const readMax = (db: Database.Database) => {
      const version = readSchemaVersion(db, workSchema);
      const query =
        version >= 2
          ? 'SELECT max(updatedAt) AS updatedAt FROM (SELECT updatedAt FROM entries UNION ALL SELECT updatedAt FROM work_settings)'
          : 'SELECT max(updatedAt) AS updatedAt FROM entries';
      const { updatedAt } = db.prepare(query).get() as { updatedAt: number | null };
      return { ...work, updatedAt: Math.max(work.updatedAt, updatedAt ?? work.createdAt) };
    };
    return this.readWorkDatabase(work.id, readMax);
  }

  private readWorkDatabase<T>(workId: string, read: (db: Database.Database) => T): T {
    const file = existingWorkFile(this.rootDir, workId);
    if (this.current?.id === workId) return read(this.current.database);
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try {
      return read(database);
    } finally {
      database.close();
    }
  }
}

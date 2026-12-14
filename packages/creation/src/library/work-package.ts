import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { createEntry, insertFileEntry } from '../content/mutations.ts';
import type {
  ImportWorkPackageInput,
  RestoreWorkSnapshotInput,
  Work,
  WorkPackageExport,
  WorkPackageInfo,
  WorkPackageFile,
  WorkPackageSource,
  WorkReplacement,
  WorkSnapshot
} from '../contracts/index.ts';
import type { CreationRepository, WorkRepository } from '../repository.ts';
import type { ReviewService } from '../review/service.ts';
import type { CreationService } from '../service.ts';

/** 在导入的暂存作品内登记，保持正式资料的目录约束、修订和字数规则。 */
export function registerImportedFiles(
  work: WorkRepository,
  files: ReadonlyArray<{ id: string; file: WorkPackageFile }>
) {
  if (!files.length) return;
  const entries = work.listEntries();
  function directory(parentId: string | null, title: string) {
    const existing = entries.find(
      e => e.section === 'resource' && e.kind === 'directory' && e.title === title && e.parentId === parentId
    );
    return (
      existing?.id ??
      createEntry(work, {
        workId: work.workId,
        commandId: randomUUID(),
        section: 'resource',
        kind: 'directory',
        title,
        parentId
      }).id
    );
  }
  const root = directory(null, '未关联文件');
  for (const kind of ['resource', 'attachment'] as const) {
    const group = files.filter(item => item.file.kind === kind);
    if (!group.length) continue;
    const parentId = directory(root, kind === 'resource' ? '资料文件' : '会话附件');
    for (const { id, file } of group) insertFileEntry(work, { entryId: id, parentId, fileName: file.name });
  }
}

export class WorkPackageChangedError extends Error {
  constructor() {
    super('作品包或本机作品已变化，请重新确认导入');
  }
}

function checkSource(expected: WorkPackageSource, actual: WorkPackageSource): void {
  if (actual.workId !== expected.workId || actual.version !== expected.version) throw new WorkPackageChangedError();
}

/** 作品包导出与导入：包内包含正式作品、附件、作品技能与会话历史；待接受修改留在本机。 */
export class WorkPackageService {
  private readonly repository: CreationRepository;
  private readonly creation: CreationService;
  private readonly review: ReviewService;
  /** 展开目录按作品固定，导入依次进行：同一部作品的两次导入不会同时展开到一个目录里。 */
  private importing: Promise<unknown> = Promise.resolve();

  constructor(repository: CreationRepository, creation: CreationService, review: ReviewService) {
    this.repository = repository;
    this.creation = creation;
    this.review = review;
  }

  inspectFiles(workId: string) {
    return this.repository.inspectWorkFiles(workId);
  }

  async inspect(path: string): Promise<WorkPackageInfo> {
    absolutePath(path);
    const info = await this.repository.inspectWorkPackage(path);
    const existing = this.repository.library.registeredWork(info.work.id);
    return { ...info, existingTitle: existing?.title ?? null };
  }

  export(workId: string, path: string, include?: string[]): Promise<WorkPackageExport> {
    absolutePath(path);
    return this.repository.exportWorkPackage(workId, path, include);
  }

  listBackupSources() {
    return this.repository.listWorkBackupSources();
  }

  /** 预览只授权一个来源和一种操作；展开期间本机作品可能变化，提交时再核对覆盖目标。 */
  import(input: ImportWorkPackageInput): Promise<WorkReplacement> {
    const imported = this.importing.then(() => this.importPackage(input));
    this.importing = imported.catch(() => undefined);
    return imported;
  }

  private async importPackage(input: ImportWorkPackageInput): Promise<WorkReplacement> {
    absolutePath(input.path);
    const { commandId, path, mode, source } = input;
    const selection = input.selection;
    if (mode !== 'overwrite' && selection && (selection.local.length || selection.reuse.length))
      throw new Error('只有覆盖时可以沿用本机文件');
    const parameters = [
      'importWorkPackage',
      path,
      mode,
      source.workId,
      source.version,
      selection?.include,
      selection?.local,
      selection?.reuse
    ];
    const library = this.repository.library;
    // 已提交的命令只返回原回执，下载的临时包此时可能已清理。
    const receipt = library.readReceipt<Work>(commandId, parameters);
    if (receipt) return { work: receipt, files: [] };
    const info = this.repository.readWorkPackage(path);
    checkSource(source, info.source);
    const packaged = info.work;
    const workId = mode === 'copy' ? randomUUID() : packaged.id;
    const staged = await this.repository.stageWorkPackage(path, workId, selection);
    let undo: (() => void) | undefined;
    try {
      checkSource(source, staged);
      const work = this.creation.commit(null, commandId, parameters, { kind: 'library' }, () => {
        if (library.getTrashedWork(packaged.id))
          throw new Error('作品库回收站中有同一部作品，请先恢复或永久删除后再导入');
        const previous = mode === 'copy' ? null : library.getWork(workId);
        if ((mode === 'overwrite') !== Boolean(previous)) throw new WorkPackageChangedError();
        const title = mode === 'copy' ? `${packaged.title}（副本）` : packaged.title;
        const imported = { ...packaged, id: workId, title, updatedAt: Date.now() };
        if (previous) {
          this.replaceContent(workId);
          library.updateWork(imported);
        } else library.insertWork(imported);
        undo = this.repository.installStagedWork(workId, previous ?? null);
        return imported;
      });
      return { work, files: this.repository.pruneWorkSnapshots(work.id) };
    } catch (error) {
      undo?.();
      throw error;
    } finally {
      this.repository.discardStagedWork(workId);
    }
  }

  listSnapshots(): WorkSnapshot[] {
    return this.repository.listWorkSnapshots();
  }

  /** 恢复快照会替换作品；找回中断前的原目录则沿用本机登记和待审修改。 */
  restore(input: RestoreWorkSnapshotInput): WorkReplacement {
    const { commandId, workId } = input;
    const recoveryVersion = 'recoveryVersion' in input ? input.recoveryVersion : undefined;
    let move: ReturnType<CreationRepository['restoreWorkSnapshot']> | undefined;
    try {
      const work = this.creation.commit(
        null,
        commandId,
        recoveryVersion ? ['recoverDirectory', workId, recoveryVersion] : ['restoreWorkSnapshot', workId],
        { kind: 'library' },
        () => {
          const registered = this.repository.library.registeredWork(workId);
          if (!registered) throw new Error('作品不存在');
          const original = recoveryVersion ? registered : this.repository.readWorkSnapshot(workId);
          const restored = { ...original, updatedAt: Date.now() };
          if (!recoveryVersion) this.replaceContent(workId);
          this.repository.library.updateWork(restored);
          move = this.repository.restoreWorkSnapshot(workId, recoveryVersion);
          return restored;
        }
      );
      return { work, files: move?.replaced ? [move.replaced] : [] };
    } catch (error) {
      move?.undo();
      throw error;
    }
  }

  /** 作品内容整体替换：待审修改的基线随之失效，全部拒绝；已打开的作品视图指向旧内容，从工作台移除。 */
  private replaceContent(workId: string): void {
    this.review.rejectWork(workId);
    const workbench = this.repository.library.readWorkbench();
    this.repository.library.writeWorkbench({
      activeWorkId: workbench.activeWorkId === workId ? null : workbench.activeWorkId,
      works: workbench.works.filter(item => item.workId !== workId)
    });
  }
}

function absolutePath(path: string): void {
  if (!isAbsolute(path)) throw new Error('作品包需要绝对路径');
}

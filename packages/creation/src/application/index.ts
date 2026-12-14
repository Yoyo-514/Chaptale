import { AgentRecordService } from '../agent/records.ts';
import { AgentRelationService } from '../agent/relations.ts';
import { formalVectorTexts, searchVectorTexts, searchWork, type SearchServices } from '../agent/search.ts';
import { CreationAgentService } from '../agent/service.ts';
import { TrashService } from '../content/trash.ts';
import type {
  AddGeneratedImageFileInput,
  CreationAgentCommand,
  CreationAgentCommands,
  CreationAgentContext,
  CreationAuthorCommand,
  CreationAuthorCommands,
  CreationCommands,
  CreationResult,
  Entry,
  SearchWorkInput,
  Work,
  WorkSearchPage
} from '../contracts/index.ts';
import { DraftConflictError, EntryLocationConflictError, RevisionConflictError } from '../errors.ts';
import { addFiles, addGeneratedImageFile, locateFile, prepareWorkFiles } from '../files/entry-files.ts';
import { exportFiles, fileCommandValidator, importFiles, prepareImport, type FileCommand } from '../files/exchange.ts';
import { WorkPackageChangedError, WorkPackageService } from '../library/work-package.ts';
import { WorkTrashService } from '../library/work-trash.ts';
import { RecordService } from '../records/service.ts';
import { RelationService } from '../relations/service.ts';
import type { CreationRepository, SessionIndexRepository } from '../repository.ts';
import { ReviewService } from '../review/service.ts';
import { replaceText, undoReplaceText } from '../search/replace-text.ts';
import { searchText } from '../search/text-search.ts';
import { VectorIndexService, type VectorText } from '../search/vector-index.ts';
import { CreationService } from '../service.ts';
import { authorValidator, agentValidator } from './schema.ts';

export { agentInputs } from './schema.ts';
export type { StoredVector, VectorIndexState, VectorIndexTarget, VectorText } from '../search/vector-index.ts';
type AuthorValue = Extract<CreationAuthorCommands[keyof CreationAuthorCommands]['output'], { ok: true }>['value'];
type CreationValue = Extract<CreationCommands[keyof CreationCommands]['output'], { ok: true }>['value'];
type AgentValue = Extract<CreationAgentCommands[keyof CreationAgentCommands]['output'], { ok: true }>['value'];

/** 应用入口固定调用身份，校验请求并协调领域服务。 */
export class CreationApplication {
  private readonly repository: CreationRepository;
  private readonly service: CreationService;
  private readonly review: ReviewService;
  private readonly agent: CreationAgentService;
  private readonly trash: TrashService;
  private readonly workTrash: WorkTrashService;
  private readonly workPackages: WorkPackageService;
  private readonly records: RecordService;
  private readonly relations: RelationService;
  /** 向量索引只供同一进程里调用 embedding 服务的宿主使用，不经请求入口。 */
  readonly vectorIndex: VectorIndexService;
  /** 会话索引只供宿主搜索会话历史，不经请求入口。 */
  readonly sessionIndex: SessionIndexRepository;
  private readonly search: SearchServices;
  /** 作品替换期间拒绝新请求，不把针对旧内容的操作排到替换之后。 */
  private readonly replacing = new Set<string>();
  private readonly active = new Map<string, number>();

  assertWorkAvailable(workId: string | null): void {
    if (workId && this.replacing.has(workId)) throw new Error('这部作品正在导入或恢复，请完成后重试');
  }

  /** 文件交换和宿主会话准备跨越异步 IO，尚未结束时不能替换原目录。 */
  async useWork<T>(workId: string, run: () => Promise<T>): Promise<T> {
    this.assertWorkAvailable(workId);
    this.active.set(workId, (this.active.get(workId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = this.active.get(workId)! - 1;
      if (remaining) this.active.set(workId, remaining);
      else this.active.delete(workId);
    }
  }

  async replaceWork<T>(workId: string, replace: () => Promise<T>): Promise<T> {
    this.assertWorkAvailable(workId);
    if (this.active.has(workId)) throw new Error('这部作品仍有操作未完成，请稍后重试');
    this.replacing.add(workId);
    try {
      return await replace();
    } finally {
      this.replacing.delete(workId);
    }
  }

  /** 宿主核对会话归属时只查本机登记，不打开作品库计算最近编辑时间。 */
  registeredWork(workId: string): Work | undefined {
    return this.repository.library.registeredWork(workId);
  }

  /** 一次取齐已登记作品的文件目录，列历史时不再逐部查验归属。 */
  registeredWorkFileDirs(): { workId: string; filesDir: string }[] {
    return this.repository.library.listRegisteredWorks().map(({ id }) => ({
      workId: id,
      filesDir: this.repository.work(id).filesDir()
    }));
  }

  /** 供宿主定位单部作品的文件目录；纯查询，不创建目录。 */
  workFilesDir(workId: string): string {
    return this.service.workFilesDir(workId);
  }

  /** 供宿主归档生图文件：直接复制本机已落盘图片并原子写入 entries 与 image_generations。 */
  async addGeneratedImageFile(input: AddGeneratedImageFileInput): Promise<CreationResult<Entry>> {
    try {
      return { ok: true, value: await addGeneratedImageFile(this.service, input) };
    } catch (error) {
      return creationFailure(error);
    }
  }

  constructor(repository: CreationRepository) {
    this.repository = repository;
    this.service = new CreationService(repository);
    this.review = new ReviewService(repository, this.service);
    this.trash = new TrashService(repository, this.service, this.review);
    this.workTrash = new WorkTrashService(repository, this.service, this.review);
    this.workPackages = new WorkPackageService(repository, this.service, this.review);
    this.records = new RecordService(repository, this.service, this.review);
    this.relations = new RelationService(repository, this.service, this.review);
    const agentRecords = new AgentRecordService(repository, this.service, this.review);
    const agentRelations = new AgentRelationService(repository, this.service, this.review);
    this.agent = new CreationAgentService(
      repository,
      this.service,
      this.review,
      this.trash,
      agentRecords,
      agentRelations
    );
    this.search = { repository, review: this.review, records: agentRecords, relations: agentRelations };
    this.sessionIndex = repository.sessionIndex;
    this.vectorIndex = new VectorIndexService(repository, workId => formalVectorTexts(this.search, workId));
  }

  /**
   * 语义检索的两步只供同一进程里调用 embedding 服务的宿主使用，不经请求入口。
   * 第一步：这次检索范围里还没有向量的文字，宿主算好后用 vectorIndex.save 保存。
   */
  missingSearchVectors(context: CreationAgentContext, input: SearchWorkInput): CreationResult<VectorText[]> {
    try {
      return {
        ok: true,
        value: this.vectorIndex.missing(input.workId, searchVectorTexts(this.search, context, input))
      };
    } catch (error) {
      return creationFailure(error);
    }
  }

  /** 第二步：带 input.question 的向量检索，结果与关键词命中合并排名。 */
  searchWork(
    context: CreationAgentContext,
    input: SearchWorkInput,
    question: Float32Array
  ): CreationResult<WorkSearchPage> {
    try {
      return { ok: true, value: searchWork(this.search, context, input, question) };
    } catch (error) {
      return creationFailure(error);
    }
  }

  subscribe(listener: Parameters<CreationService['subscribe']>[0]): () => void {
    return this.service.subscribe(listener);
  }

  execute<K extends keyof CreationCommands>(command: {
    method: K;
    input: CreationCommands[K]['input'];
  }): Promise<CreationCommands[K]['output']>;
  execute(command: unknown): Promise<CreationResult<CreationValue>>;
  async execute(command: unknown): Promise<CreationResult<CreationValue>> {
    if (!fileCommandValidator.Check(command)) return this.executeAuthor(command);
    try {
      const file = command as FileCommand;
      if ('workId' in file.input && file.method !== 'restoreWorkSnapshot')
        return await this.useWork(file.input.workId, () => this.executeFile(file));
      return await this.executeFile(file);
    } catch (error) {
      return creationFailure(error);
    }
  }

  private async executeFile(file: FileCommand): Promise<CreationResult<CreationValue>> {
    switch (file.method) {
      case 'prepareImport':
        return { ok: true, value: await prepareImport(file.input.paths) };
      case 'importFiles':
        return { ok: true, value: await importFiles(this.service, file.input) };
      case 'exportFiles':
        return { ok: true, value: await exportFiles(this.service, file.input) };
      case 'addFiles':
        return { ok: true, value: await addFiles(this.service, file.input) };
      case 'inspectWorkFiles':
        return { ok: true, value: this.workPackages.inspectFiles(file.input.workId) };
      case 'inspectWorkPackage':
        return { ok: true, value: await this.workPackages.inspect(file.input.path) };
      case 'exportWorkPackage':
        return {
          ok: true,
          value: await this.workPackages.export(file.input.workId, file.input.path, file.input.include)
        };
      case 'listWorkBackupSources':
        return { ok: true, value: this.workPackages.listBackupSources() };
      case 'importWorkPackage':
        return { ok: true, value: await this.workPackages.import(file.input) };
      case 'listWorkSnapshots':
        return { ok: true, value: this.workPackages.listSnapshots() };
      case 'restoreWorkSnapshot':
        return { ok: true, value: this.workPackages.restore(file.input) };
      case 'locateFile':
        return {
          ok: true,
          value: await locateFile(this.service, file.input.workId, file.input.entryId, file.input.trashed)
        };
      case 'prepareWorkFiles':
        return { ok: true, value: await prepareWorkFiles(this.service, file.input.workId) };
    }
  }

  executeAgent<K extends keyof CreationAgentCommands>(
    context: CreationAgentContext,
    command: { method: K; input: CreationAgentCommands[K]['input'] }
  ): CreationAgentCommands[K]['output'];
  executeAgent(context: CreationAgentContext, command: unknown): CreationResult<AgentValue>;
  executeAgent(context: CreationAgentContext, command: unknown): CreationResult<AgentValue> {
    if (!agentValidator.Check(command)) return invalidRequest();
    try {
      const request = command as CreationAgentCommand;
      if ('workId' in request.input) this.assertWorkAvailable(request.input.workId);
      return { ok: true, value: this.agent.execute(context, request) };
    } catch (error) {
      return creationFailure(error);
    }
  }

  executeAuthor<K extends keyof CreationAuthorCommands>(command: {
    method: K;
    input: CreationAuthorCommands[K]['input'];
  }): CreationAuthorCommands[K]['output'];
  executeAuthor(command: unknown): CreationResult<AuthorValue>;
  executeAuthor(command: unknown): CreationResult<AuthorValue> {
    if (!authorValidator.Check(command)) return invalidRequest();
    try {
      return { ok: true, value: this.executeBusiness(command as CreationAuthorCommand) };
    } catch (error) {
      return creationFailure(error);
    }
  }

  private executeBusiness(command: CreationAuthorCommand): AuthorValue {
    if ('workId' in command.input) this.assertWorkAvailable(command.input.workId);
    switch (command.method) {
      case 'listWorks':
        return this.service.listWorks();
      case 'readWritingGuidelines':
        return this.service.readWritingGuidelines(command.input.workId);
      case 'writeWritingGuidelines':
        return this.service.writeWritingGuidelines(command.input);
      case 'listEntries':
        return this.service.listEntries(command.input.workId);
      case 'readSessionState':
        return this.service.readSessionState();
      case 'selectSession':
        return this.service.selectSession(command.input);
      case 'forgetSessions':
        return this.service.forgetSessions(command.input.sessionIds);
      case 'readWorkbench':
        return this.service.readWorkbench();
      case 'writeWorkbench':
        return this.service.writeWorkbench(command.input);
      case 'createWork':
        return this.service.createWork(command.input);
      case 'initializeWork':
        return this.service.initializeWork(command.input);
      case 'createEntry':
        return this.service.createEntry(command.input);
      case 'saveDocument':
        return this.service.saveDocument(command.input);
      case 'readSaveReceipt':
        return this.service.readSaveReceipt(command.input);
      case 'readDocument':
        return this.service.readDocument(command.input.workId, command.input.documentId);
      case 'renameEntry':
        return this.service.renameEntry(command.input);
      case 'moveEntry':
        return this.service.moveEntry(command.input);
      case 'createRecord':
        return this.records.create(command.input);
      case 'updateRecord':
        return this.records.update(command.input);
      case 'moveRecord':
        return this.records.move(command.input);
      case 'removeRecord':
        return this.records.remove(command.input);
      case 'listSourceReviews':
        return this.records.sourceReviews(command.input.workId);
      case 'confirmChapter':
        return this.records.confirmChapter(command.input);
      case 'createRelation':
        return this.relations.create(command.input);
      case 'updateRelation':
        return this.relations.update(command.input);
      case 'removeRelation':
        return this.relations.remove(command.input);
      case 'listTrash':
        return this.trash.list(command.input.workId);
      case 'previewTrash':
        return this.trash.preview(command.input.workId, command.input.entryIds);
      case 'trashEntries':
        return this.trash.trash(command.input);
      case 'restoreTrash':
        return this.trash.restore(command.input);
      case 'purgeTrash':
        return this.trash.purge(command.input);
      case 'listTrashedWorks':
        return this.workTrash.list();
      case 'previewTrashWork':
        return this.workTrash.preview(command.input.workId);
      case 'trashWork':
        return this.workTrash.trash(command.input);
      case 'restoreWork':
        return this.workTrash.restore(command.input);
      case 'purgeWork':
        return this.workTrash.purge(command.input);
      case 'readTrashedDocument':
        return this.trash.readDocument(command.input.workId, command.input.documentId);
      case 'writeDraft':
        return this.service.writeDraft(command.input);
      case 'discardDraft':
        return this.service.discardDraft(command.input.workId, command.input.documentId, command.input.draftId);
      case 'readDraftState':
        return this.service.readDraftState(command.input.workId, command.input.documentId);
      case 'readRevision':
        return this.service.readRevision(command.input.workId, command.input.revisionId);
      case 'replaceText': {
        const { input } = command;
        return this.service.commit(
          input.workId,
          input.commandId,
          ['replaceText', input],
          { kind: 'textReplacement' },
          () => replaceText(this.search.repository, input)
        );
      }
      case 'undoReplaceText': {
        const { input } = command;
        return this.service.commit(
          input.workId,
          input.commandId,
          ['undoReplaceText', input],
          { kind: 'textReplacement' },
          () => undoReplaceText(this.search.repository, input)
        );
      }
      case 'searchText':
        return searchText(this.search.repository.work(command.input.workId), command.input);
      case 'listRevisions':
        return this.service.listRevisions(command.input.workId, command.input.documentId);
      case 'getImageGeneration':
        return this.service.readImageGeneration(command.input.workId, command.input.entryId, command.input.trashed);
      case 'snapshot':
        return this.service.snapshot(command.input.workId);
      case 'readChanges':
        return this.service.readChanges(command.input.cursor, command.input.limit);
      case 'listReviewItems':
        return this.review.items(command.input.sessionId);
      case 'listReviewResults':
        return this.review.listResults(command.input.sessionId);
      case 'reportReviewResults':
        return this.review.reportResults(command.input.sessionId, command.input.resultIds);
      case 'decidePending':
        return this.review.decidePending(command.input);
      case 'listPendingChanges':
        return this.review.list(command.input.workId, command.input.sessionId);
      case 'readReview':
        return this.review.read(command.input.changeId);
      case 'updateReview':
        return this.review.update(command.input);
      case 'decideReview':
        return this.review.decide(command.input);
      case 'updateRecordReview':
        return this.review.updateRecord(command.input);
      case 'updateRelationReview':
        return this.review.updateRelation(command.input);
      case 'relinkResource':
        return this.review.relink(command.input);
    }
  }

  close(): void {
    this.service.close();
  }
}
function invalidRequest(): CreationResult<never> {
  return { ok: false, error: { code: 'invalid-request', message: '作品请求参数无效' } };
}
function creationFailure(error: unknown): CreationResult<never> {
  if (error instanceof WorkPackageChangedError)
    return { ok: false, error: { code: 'work-package-changed', message: error.message } };
  return {
    ok: false,
    error:
      error instanceof RevisionConflictError ||
      error instanceof DraftConflictError ||
      error instanceof EntryLocationConflictError
        ? error.toJSON()
        : { code: 'failed', message: error instanceof Error ? error.message : '作品请求失败' }
  };
}

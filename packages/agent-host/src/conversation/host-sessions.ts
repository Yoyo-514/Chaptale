import { type ExtensionFactory, SessionManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

import type { CreationApplication } from '@chaptale/creation/application';

import {
  isInsideSessionAttachments,
  locateSessionAttachment,
  moveSessionFiles,
  sessionAttachmentContextExtension
} from '../attachments/index.ts';
import {
  createGenerateImageTool,
  type HostImageGenerationService,
  type ResolvedSessionImageSource
} from '../images/index.ts';
import { normalizeMode, type SessionInstructions } from '../instructions/instructions.ts';
import type { HostMcpService, SessionMcpBridge } from '../mcp/index.ts';
import type { ToolAuthorizer } from '../permissions/tool-authorizer.ts';
import {
  type BranchView,
  type ChatAttachment,
  type HistoryItem,
  type HostChange,
  type InstructionPreset,
  type HostCommands,
  instructionsEntryType,
  type ModelRef,
  modeEntryType,
  type SessionGeneratedImage,
  type SessionView
} from '../protocol/index.ts';
import type { HostRetrievalService } from '../retrieval/service.ts';
import type { HostSessionPool } from '../session/session-pool.ts';
import { HostSessionOpenError, openHostSessionManager } from '../session/session-storage.ts';
import type { AppSettingsStore } from '../settings/app-settings.ts';
import type { HostSkillsService, SessionSkillsState } from '../skills/index.ts';
import type { HostToolDecision, HostToolRequest } from '../tools/tool-access.ts';
import { rejectPendingChanges } from '../work/review-results.ts';
import type { SessionWork, SessionWorks } from '../work/session-work.ts';
import {
  createWorkTools,
  workModePrompt,
  workToolsPrompt,
  workToolNames,
  workWriteToolNames
} from '../work/tools/index.ts';
import { damagedHistory, sessionHistory, type SessionHistory } from './history.ts';
import { instructionCallbacks, LiveSession } from './live-session.ts';
import { transcriptView } from './message-view.ts';
import { latestLeafThrough } from './session-tree.ts';

/** 未归属会话所在的子目录；作品 ID 不会与它重名。 */
const unassignedFolder = 'unassigned';

// 作品包恢复的只读历史与作品文件目录同级。
const archiveFolder = 'history';
const archiveDir = (filesDir: string) => join(dirname(filesDir), archiveFolder);

// 副本保留原生 JSONL 的会话 ID；历史列表和删除操作要能区分它与原会话。
const archiveId = (workId: string, file: string) => `backup:${workId}:${basename(file)}`;

/** 已打开的会话；只读历史只有视图，没有可继续的会话。 */
interface OpenSession {
  view: SessionView;
  /** JSONL 头里真正的原生会话 ID（备份历史显示 ID 带 backup: 前缀，附件目录仍用原生 ID）。 */
  storageSessionId: string | null;
  live?: LiveSession;
  mcp?: SessionMcpBridge;
}

interface StoredHistory {
  item: HistoryItem;
  /** 备份历史的显示 ID 带 backup: 前缀，附件目录用 SDK 读到的原生 ID。 */
  storageSessionId: string;
}

/** 在已投影的会话消息中查找指定会话生成图记录（覆盖顶层与嵌套工具结果）。 */
function findSessionGeneratedImage(view: SessionView, attachmentId: string): SessionGeneratedImage | undefined {
  for (const message of view.messages) {
    const direct = message.toolInfo?.generatedImages?.find(item => item.attachmentId === attachmentId);
    if (direct) return direct;
    if (!message.nestedTools) continue;
    for (const nested of message.nestedTools) {
      const inner = nested.info?.generatedImages?.find(item => item.attachmentId === attachmentId);
      if (inner) return inner;
    }
  }
  return undefined;
}

export interface HostSessionsOptions {
  /** 会话历史根目录：归属作品的会话在 `<作品 ID>/` 子目录，未归属的在 `unassigned/`。 */
  sessionDir: string;
  /** 附件落盘早于 running，准备期间也不能搬走会话。 */
  preparing: ReadonlySet<string>;
  /** 未归属会话的空工作目录，只用来列出工具名。 */
  cwd: string;
  tools: (cwd: string) => ToolDefinition[];
  creation?: CreationApplication;
  retrieval: HostRetrievalService;
  images: HostImageGenerationService;
  allowAgentImages: () => boolean;
  pool: HostSessionPool;
  settings: AppSettingsStore;
  skills: HostSkillsService;
  mcp: HostMcpService;
  works: SessionWorks;
  authorizer: ToolAuthorizer;
  emit: (change: HostChange) => void;
  /** 作者选了模型；设置写入失败时抛错，会话不创建。 */
  rememberModel: (model: ModelRef, preset: InstructionPreset) => Promise<void>;
  /** 本机设置变了，通知界面。 */
  onSettingsChanged: () => void;
}

/**
 * 已打开的会话：新建、按历史文件打开、关闭、归入作品与删除。
 * 原生会话由会话池持有，这里把它们接上指令、作品工具、技能、MCP 与授权。
 */
export class HostSessions {
  private readonly open = new Map<string, OpenSession>();
  private readonly opening = new Map<string, Promise<string>>();
  private readonly options: HostSessionsOptions;

  constructor(options: HostSessionsOptions) {
    this.options = options;
  }

  views(): SessionView[] {
    return [...this.open.values()].map(({ view }) => view);
  }

  view(id: string): SessionView {
    return this.get(id).view;
  }

  /** 可继续的会话；未打开或只读历史时为 undefined。 */
  find(id: string): LiveSession | undefined {
    return this.open.get(id)?.live;
  }

  live(id: string): LiveSession {
    const { live } = this.get(id);
    if (!live) throw new Error('该会话为只读历史，不能继续，请新建会话');
    return live;
  }

  /** 应用注册给会话的工具名；作品工具随作品应用装配。 */
  toolNames(): string[] {
    return this.tools(this.options.cwd).map(tool => tool.name);
  }

  /** 新会话复制一份指令与默认模式，之后与设置各自独立；指定作品时先归入作品再交给界面。 */
  async create(input: HostCommands['create']['input']): Promise<string> {
    const { model, workId } = input;
    const { settings, skills, works } = this.options;
    const work = works.find(workId);
    if (workId !== null && !work) throw new Error('目标作品不存在');
    const cwd = await works.directory(work);
    const applied = settings.instructionsFor(input.instructions);
    const defaultMode = applied.preset === 'editor' ? 'discuss' : settings.defaultMode;
    const mode = input.mode === undefined ? defaultMode : normalizeMode(input.mode);
    const skillsState = await skills.createSessionState(work?.id ?? null);
    // 先记下作者的选择，设置写入失败时不创建会话。
    await this.options.rememberModel(model, applied.preset);
    const mcp = await this.options.mcp.createSessionBridge(work?.id ?? null);
    const { session } = await this.options.pool
      .createSession(
        { ...this.sessionInput(applied, cwd, work, skillsState, mcp), model },
        work?.id ?? unassignedFolder
      )
      .catch((error: unknown) => {
        mcp.dispose();
        throw error;
      });
    session.sessionManager.appendCustomEntry(instructionsEntryType, { ...applied });
    session.sessionManager.appendCustomEntry(modeEntryType, { mode });
    const live = new LiveSession(session, applied, mode, this.options.emit, {
      workId: work?.id ?? null,
      creation: this.options.creation,
      skills: skillsState,
      mcp,
      imageGenerationEnabled: null,
      globalAllowImageGeneration: this.options.allowAgentImages()
    });
    return this.attach({ view: live.view, storageSessionId: session.sessionId, live, mcp });
  }

  /** 全局生图开关变化后刷新全部已打开会话的工具声明状态。 */
  syncImageGenerationPolicy(allow: boolean): void {
    for (const live of this.lives()) {
      live.setGlobalAllowImageGeneration(allow);
    }
  }

  /** 解析会话内生成图附件的物理路径与溯源元数据，供统一归档入口落库。 */
  async resolveSessionGeneratedImage(sessionKey: string, attachmentId: string): Promise<ResolvedSessionImageSource> {
    const record = this.findOpenSession(sessionKey);
    if (!record) throw new Error('目标会话未打开，无法归档会话生成图');
    if (!record.storageSessionId) throw new Error('当前会话历史缺少会话标识，无法定位生成图');
    const located = await locateSessionAttachment(record.view.file, record.storageSessionId, attachmentId);
    const found = findSessionGeneratedImage(record.view, attachmentId);
    if (!found) throw new Error('未找到对应的生成图溯源记录');
    return {
      path: located.path,
      generation: found.generation,
      markArchived: async entryId => {
        if (record.live) {
          record.live.markGeneratedImageArchived(attachmentId, entryId);
          return;
        }
        // 只读/备份历史不改写 JSONL 原件，仅更新内存视图状态供本次界面展示。
        found.archivedEntryId = entryId;
        this.options.emit({ kind: 'session', session: record.view });
      }
    };
  }

  /** 定位已打开会话（含只读与备份历史）中的附件原件路径；支持按句柄 ID 或原生会话 ID 查找。 */
  async locateAttachment(id: string, attachmentId: string): Promise<ChatAttachment & { path: string }> {
    const record = this.findOpenSession(id);
    if (!record) throw new Error('会话未打开，请重新选择历史会话');
    if (!record.storageSessionId) throw new Error('当前会话历史缺少会话标识，无法定位附件');
    return locateSessionAttachment(record.view.file, record.storageSessionId, attachmentId);
  }

  /** 同一历史文件只打开一次；正在打开时共用同一次操作。 */
  openFile(file: string): Promise<string> {
    const { creation } = this.options;
    const archive = this.archiveWorkId(file);
    const workId = archive ?? this.workIdOf(file);
    if (creation && workId) return creation.useWork(workId, () => this.openHistory(file, workId, archive !== null));
    return this.openHistory(file, workId, false);
  }

  private openHistory(file: string, workId: string | null, archived: boolean): Promise<string> {
    const existing = [...this.open.values()].find(record => record.view.file === file);
    if (existing) return Promise.resolve(existing.view.id);
    const pending = this.opening.get(file);
    if (pending) return pending;
    const operation = this.restore(file, workId, archived);
    this.opening.set(file, operation);
    const finished = () => {
      this.opening.delete(file);
    };
    void operation.then(finished, finished);
    return operation;
  }

  async close(id: string): Promise<void> {
    const { live, mcp } = this.get(id);
    this.open.delete(id);
    mcp?.dispose();
    if (live) {
      await live.stop(true);
      await this.options.pool.close(id);
      live.detach();
    }
    this.options.emit({ kind: 'closed', id });
  }

  /** 目录名只提供候选 ID，须与已登记作品的完整归档路径相符。 */
  private archiveWorkId(file: string): string | null {
    const { creation } = this.options;
    const dir = dirname(file);
    if (!creation || basename(dir) !== archiveFolder) return null;
    const workId = basename(dirname(dir));
    return creation.registeredWork(workId) && archiveDir(creation.workFilesDir(workId)) === dir ? workId : null;
  }

  /** 存放历史的目录：会话目录下按作品分的子目录，以及各作品备份里恢复出来的历史目录。 */
  private async historyDirs(): Promise<
    ({ dir: string; archive: false; workId: string | null } | { dir: string; archive: true; workId: string })[]
  > {
    const { sessionDir, creation } = this.options;
    const folders = (await readdir(sessionDir, { withFileTypes: true })).filter(item => item.isDirectory());
    const archives = creation ? creation.registeredWorkFileDirs() : [];
    return [
      ...folders.map(folder => ({
        dir: join(sessionDir, folder.name),
        archive: false as const,
        workId: folder.name === unassignedFolder ? null : folder.name
      })),
      ...archives.map(({ filesDir, workId }) => ({ dir: archiveDir(filesDir), archive: true as const, workId }))
    ];
  }

  /** 按子目录汇总全部历史；排列顺序由界面决定。 */
  async history(): Promise<HistoryItem[]> {
    return (await this.storedHistory()).map(record => record.item);
  }

  private async storedHistory(): Promise<StoredHistory[]> {
    const lists = await Promise.all(
      (await this.historyDirs()).map(async location =>
        (await SessionManager.listAll(location.dir)).map(item => ({
          storageSessionId: item.id,
          item: {
            id: location.archive ? archiveId(location.workId, item.path) : item.id,
            file: item.path,
            workId: location.workId,
            title: item.name || item.firstMessage || '未命名会话',
            modified: item.modified.toISOString()
          }
        }))
      )
    );
    return lists.flat();
  }

  /** 全部历史文件及其归属：只列目录不读内容，供会话搜索补索引。 */
  async historyFiles(): Promise<{ file: string; workId: string | null }[]> {
    const lists = await Promise.all(
      (await this.historyDirs()).map(async ({ dir, workId }) => {
        // 没有恢复过备份的作品没有历史目录。
        const names = await readdir(dir).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === 'ENOENT') return [];
          throw cause;
        });
        return names.filter(name => name.endsWith('.jsonl')).map(name => ({ file: join(dir, name), workId }));
      })
    );
    return lists.flat();
  }

  /** 另一分支的只读查看：从历史文件现读，只在这份副本里移动叶子，不写文件，也不动已打开会话的分支。 */
  async viewBranch(file: string, entryId: string): Promise<BranchView> {
    const manager = await openHostSessionManager({ file, cwd: async () => dirname(dirname(file)) });
    const leafId = latestLeafThrough(manager, entryId);
    manager.branch(leafId);
    const messages = transcriptView(manager);
    // 出错后被撤出上下文、又有后续消息的回复不再显示，索引里仍有它的原文。
    if (!messages.some(message => message.entryId === entryId)) throw new Error('这条消息已不在对话中显示');
    return { leafId, messages };
  }

  /** 归入失败时保留原会话；文件成对移好后才关闭并按新工作目录重开。 */
  async assign(sessionId: string, workId: string): Promise<string | null> {
    if (!this.options.works.find(workId)) throw new Error('目标作品不存在');
    const item = (await this.history()).find(candidate => candidate.id === sessionId);
    if (!item) throw new Error('会话还没有内容，发送消息后再归入作品');
    if (item.workId !== null) throw new Error('会话已归属作品');
    const open = this.idleSession(sessionId, item.file, '归入作品');
    const target = join(this.options.sessionDir, workId, basename(item.file));
    const rollback = moveSessionFiles(item.file, target, sessionId);
    try {
      this.forget(sessionId);
    } catch (error) {
      rollback();
      throw error;
    }
    if (open) await this.close(open.view.id);
    return open ? this.openFile(target) : null;
  }

  private idleSession(sessionId: string, file: string | undefined, action: string) {
    if (file && this.opening.has(file)) throw new Error(`会话正在打开，请稍后再${action}`);
    const open = [...this.open.values()].find(record => record.view.sessionId === sessionId);
    if (open && (open.view.running || open.view.compacting || this.options.preparing.has(open.view.id)))
      throw new Error(`会话正在运行，停止后才能${action}`);
    return open;
  }

  private forget(sessionId: string): void {
    const { creation } = this.options;
    if (!creation) return;
    const result = creation.executeAuthor({ method: 'forgetSessions', input: { sessionIds: [sessionId] } });
    if (!result.ok) throw new Error(result.error.message);
  }

  private get trashDir() {
    return join(dirname(this.options.sessionDir), 'deleted-sessions');
  }

  /** 只认已提交的目录，不能把尚未完成移动或回滚的原件交给平台。 */
  async pendingCleanup(): Promise<string[]> {
    const entries = await readdir(this.trashDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return entries
      .filter(entry => entry.isDirectory() && entry.name.endsWith('.deleted'))
      .map(entry => join(this.trashDir, entry.name));
  }

  /** 每条会话单独提交。先移出历史与备份扫描的范围，再清理本机状态。 */
  private async deleteOne(sessionId: string, stored?: StoredHistory): Promise<string | undefined> {
    const open = this.idleSession(sessionId, stored?.item.file, '删除');
    const commit = async () => {
      if (open) await this.close(open.view.id);
      if (await this.options.settings.clearSessionPermissions([sessionId])) this.options.onSettingsChanged();
      if (this.options.creation) rejectPendingChanges(this.options.creation, sessionId);
      this.forget(sessionId);
    };
    if (!stored) {
      if (!open || lstatSync(open.view.file, { throwIfNoEntry: false }))
        throw new Error('找不到这条会话历史，请刷新后重试');
      await commit();
      return;
    }
    const key = join(this.trashDir, randomUUID());
    const staging = `${key}.pending`;
    const directory = `${key}.deleted`;
    const target = join(staging, basename(stored.item.file));
    let rollback: (() => void) | undefined;
    try {
      rollback = moveSessionFiles(stored.item.file, target, stored.storageSessionId);
      await commit();
      renameSync(staging, directory);
      return directory;
    } catch (error) {
      rollback?.();
      // 只清掉本次创建的空目录。移动失败且历史仍在暂存区时保留现场和恢复提示。
      if (lstatSync(staging, { throwIfNoEntry: false }) && !lstatSync(target, { throwIfNoEntry: false })) {
        const attachments = join(staging, 'attachments');
        if (lstatSync(attachments, { throwIfNoEntry: false })) rmdirSync(attachments);
        rmdirSync(staging);
      }
      throw error;
    }
  }

  async delete(sessionIds: string[]): Promise<HostCommands['deleteSessions']['output']> {
    const records = new Map((await this.storedHistory()).map(record => [record.item.id, record]));
    const result: HostCommands['deleteSessions']['output'] = { files: [], failures: [] };
    const { creation } = this.options;
    for (const sessionId of new Set(sessionIds)) {
      const record = records.get(sessionId);
      const workId = record?.item.workId;
      const remove = () => this.deleteOne(sessionId, record);
      try {
        const dir = await (workId && creation ? creation.useWork(workId, remove) : remove());
        if (dir) result.files.push(dir);
      } catch (error) {
        result.failures.push({
          sessionId,
          title: record?.item.title ?? '未命名会话',
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return result;
  }

  /** 作品的已打开会话都空闲才能继续；任一在运行时用 action 说明被拒绝的操作。 */
  assertWorkIdle(workId: string, action: string): void {
    if (this.ofWork(workId).some(([, { view }]) => view.running || view.compacting))
      throw new Error(`有会话正在运行，停止后才能${action}`);
  }

  /** 替换已提交，关闭仍然打开的会话。 */
  async closeWork(workId: string): Promise<void> {
    for (const [id] of this.ofWork(workId)) await this.close(id);
  }

  /** 先停生成。已接收的请求可能仍要用会话池，等调用方收齐回执后再释放。 */
  async stop(): Promise<void> {
    await Promise.all(this.lives().map(live => live.stop(true)));
  }

  async release(): Promise<void> {
    await this.options.pool.dispose();
    for (const live of this.lives()) live.detach();
    this.open.clear();
  }

  private lives(): LiveSession[] {
    return [...this.open.values()].flatMap(({ live }) => (live ? [live] : []));
  }

  private ofWork(workId: string): [string, OpenSession][] {
    return [...this.open].filter(([, { view }]) => view.workId === workId);
  }

  private findOpenSession(sessionKey: string): OpenSession | undefined {
    return (
      this.open.get(sessionKey) ??
      [...this.open.values()].find(
        candidate => candidate.view.sessionId === sessionKey || candidate.storageSessionId === sessionKey
      )
    );
  }

  private get(id: string): OpenSession {
    const record = this.open.get(id);
    if (!record) throw new Error('会话未打开，请重新选择历史会话');
    return record;
  }

  private attach(record: OpenSession): string {
    this.open.set(record.view.id, record);
    this.options.emit({ kind: 'session', session: record.view });
    return record.view.id;
  }

  /** 历史文件所在子目录对应的作品 ID；未归属为 null。 */
  private workIdOf(file: string): string | null {
    const folder = relative(this.options.sessionDir, dirname(file));
    return folder === unassignedFolder ? null : folder;
  }

  /** 完整历史继续对话；损坏或缺少记录的历史只读打开，不修复、不套用当前默认值。 */
  private async restore(file: string, workId: string | null, archived: boolean): Promise<string> {
    const { works } = this.options;
    const opened: {
      history?: SessionHistory;
      work?: SessionWork;
      cwd?: string;
      skills?: SessionSkillsState;
      mcp?: SessionMcpBridge;
    } = {};
    const cwd = async () => {
      opened.work = works.find(workId);
      opened.cwd = await works.directory(opened.work);
      opened.skills = await this.options.skills.createSessionState(opened.work?.id ?? null);
      opened.mcp = await this.options.mcp.createSessionBridge(opened.work?.id ?? null);
      return opened.cwd;
    };
    let result: Awaited<ReturnType<HostSessionPool['openWith']>>;
    try {
      if (archived) {
        const manager = await openHostSessionManager({ file, cwd: async () => dirname(dirname(file)) });
        opened.history = sessionHistory(manager, true);
      } else
        result = await this.options.pool.openWith({ file, cwd }, manager => {
          const history = sessionHistory(manager);
          opened.history = history;
          if (history.kind === 'readonly') return undefined;
          // SAFETY: 预检通过后才交给 prepare，工作目录、归属、技能快照与 MCP 接入已经确定。
          return this.sessionInput(history.instructions, opened.cwd!, opened.work!, opened.skills!, opened.mcp!);
        });
    } catch (error) {
      opened.mcp?.dispose();
      // 需迁移或路径错误的历史仍然报错。
      if (!(error instanceof HostSessionOpenError) || error.code !== 'recovery-required') throw error;
      opened.history = await damagedHistory(file);
    }
    // SAFETY: openWith 成功时 prepare 必已执行，损坏分支也已赋值；可继续的历史必然创建了会话。
    const history = opened.history!;
    if (history.kind === 'readonly') {
      opened.mcp?.dispose();
      // 只读视图使用新的随机 id，避免与同一会话 id 的可写副本冲突。
      const { readonly, messages, sessionId, name } = history;
      return this.attach({
        storageSessionId: sessionId,
        view: {
          id: randomUUID(),
          sessionId: archived ? archiveId(workId!, file) : sessionId,
          name,
          file,
          workId,
          running: false,
          compacting: false,
          instructions: [],
          messages,
          readonly
        }
      });
    }
    const live = new LiveSession(result!.session, history.instructions, history.mode, this.options.emit, {
      workId,
      creation: this.options.creation,
      skills: opened.skills,
      mcp: opened.mcp,
      imageGenerationEnabled: history.imageGenerationEnabled,
      globalAllowImageGeneration: this.options.allowAgentImages()
    });
    return this.attach({ view: live.view, storageSessionId: live.session.sessionId, live, mcp: opened.mcp });
  }

  private tools(cwd: string): ToolDefinition[] {
    const tools = [...this.options.tools(cwd)];
    if (this.options.creation)
      tools.push(...createWorkTools(this.options.creation, this.options.retrieval, id => this.live(id).view.mode!));
    tools.push(
      createGenerateImageTool({
        service: this.options.images,
        resolveSession: sessionId => {
          const live = this.live(sessionId);
          return {
            workId: live.view.workId,
            sessionFile: live.view.file,
            recordUsage: (provider, model, usage, note) =>
              live.session.sessionManager.appendUsage('image', provider, model, usage, note),
            locateAttachment: attachmentId =>
              locateSessionAttachment(live.view.file, live.session.sessionId, attachmentId)
          };
        }
      })
    );
    return tools;
  }

  /** 作品工具无需逐次确认；讨论模式下写工具即使经 tool_search 加载或嵌套调用也不执行。 */
  private authorizeWorkTool(request: { sessionId: string; toolName: string }): HostToolDecision {
    if (workWriteToolNames.has(request.toolName) && this.live(request.sessionId).view.mode === 'discuss')
      return { allow: false, reason: '当前为讨论模式，作品只读' };
    return { allow: true };
  }

  /** 交给会话池的装配：指令回调、系统提示词、技能，以及带授权的工具。 */
  private sessionInput(
    applied: SessionInstructions,
    cwd: string,
    work: SessionWork,
    skillsState: SessionSkillsState,
    mcp: SessionMcpBridge
  ) {
    const { creation, works, authorizer } = this.options;
    const callbacks = instructionCallbacks(applied);
    return {
      cwd,
      ...callbacks,
      ...(creation && {
        systemPrompt: () => `${callbacks.systemPrompt()}\n\n${workToolsPrompt}${works.prompt(work)}`
      }),
      skills: () => skillsState.currentSkills(),
      extensions: (manager: SessionManager) => {
        const file = manager.getSessionFile();
        const extensions: ExtensionFactory[] = [];
        if (file) extensions.push(sessionAttachmentContextExtension(file, manager.getSessionId()));
        // 审阅和直改的工具相同。按本轮实际模式声明独立分段，不改写稳定的创作指令。
        if (creation)
          extensions.push(pi => {
            pi.on('before_agent_start', event => {
              const mode = this.live(manager.getSessionId()).view.mode!;
              event.systemPromptOptions.sections.work_mode = workModePrompt[mode];
            });
          });
        return extensions;
      },
      toolAccess: {
        tools: this.tools(cwd),
        mcpExtensions: mcp.extensions,
        authorize: async (request: HostToolRequest, signal: AbortSignal | undefined) => {
          if (creation && workToolNames.has(request.toolName)) return this.authorizeWorkTool(request);
          // 作品进了回收站后，会话不再按作品规则放行，也不能保存作品级规则。
          const workId = work && works.find(work.id) ? work.id : null;
          return authorizer.authorize(
            request,
            {
              workId,
              mcp,
              allowsSkillTarget: target => skillsState.allowsTarget(target),
              allowsAttachmentTarget: target => {
                const record = this.open.get(request.sessionId);
                if (!record?.storageSessionId) return false;
                return isInsideSessionAttachments(record.view.file, record.storageSessionId, target);
              },
              authorizeImageGeneration: async () => {
                const live = this.find(request.sessionId);
                const override = live?.view.imageGenerationEnabled;
                const stored = await this.options.images.config.settings();
                const allowed = override ?? stored.allowAgent;
                if (!allowed) {
                  return {
                    allow: false,
                    reason: '当前会话未开启 Agent 自动生图，请在图像生成设置或会话选项中开启'
                  };
                }
                return { allow: true };
              }
            },
            signal
          );
        },
        onToolsLoaded: (sessionId: string) => this.live(sessionId).syncWorkTools(),
        onToolActivity: (sessionId: string, event: Parameters<LiveSession['toolActivity']>[0]) =>
          this.find(sessionId)?.toolActivity(event)
      }
    };
  }
}

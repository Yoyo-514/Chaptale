import type { ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { CreationApplication } from '@chaptale/creation/application';
import type { ImportWorkPackageInput, WorkImportResult } from '@chaptale/creation/contracts';

import { HostSessions } from '../conversation/host-sessions.ts';
import type { LiveSession } from '../conversation/live-session.ts';
import { HistorySearch } from '../history-search/history-search.ts';
import { HostImageGenerationService, ImageGenerationConfiguration, ImageStagingStore } from '../images/index.ts';
import { normalizeInstructions, normalizeMode } from '../instructions/instructions.ts';
import { HostMcpService } from '../mcp/index.ts';
import { ToolAuthorizer } from '../permissions/tool-authorizer.ts';
import type {
  AgentInstructions,
  HostChange,
  HostCommand,
  HostEvent,
  HostState,
  InstructionPreset,
  ModelChoice,
  ModelRef
} from '../protocol/index.ts';
import type { EmbeddingConfiguration } from '../retrieval/config.ts';
import { HostRetrievalService } from '../retrieval/service.ts';
import type { HostModelConfiguration } from '../runtime/model-configuration.ts';
import { HostSessionPool } from '../session/session-pool.ts';
import { AppSettingsStore } from '../settings/app-settings.ts';
import { HostSkillsService } from '../skills/index.ts';
import { SessionWorks } from '../work/session-work.ts';

export interface HostApplicationOptions {
  /** 未归属作品的会话使用的空工作目录。 */
  cwd: string;
  agentDir: string;
  /** 会话历史根目录：归属作品的会话在 `<作品 ID>/` 子目录，未归属的在 `unassigned/`。 */
  sessionDir: string;
  /** 手动生图本机暂存目录；省略时取 `sessionDir` 同级的 `generated/`。 */
  generatedDir?: string;
  /** 应用数据目录下的设置文件绝对路径，不进作品备份。 */
  settingsFile: string;
  /** 作者尚未设置全局默认时，新会话复制的应用内置指令。 */
  builtinInstructions: AgentInstructions;
  modelRuntime: ModelRuntime;
  modelConfiguration: HostModelConfiguration;
  embeddingConfiguration: EmbeddingConfiguration;
  /** 图像生成配置目录与档案存储；省略时从 settingsFile 同级的 config 目录初始化。 */
  imageGenerationConfiguration?: ImageGenerationConfiguration;
  /** 仅用于测试覆盖 ComfyUI 轮询间隔（毫秒）。 */
  comfyPollIntervalMs?: number;
  tools: (cwd: string) => ToolDefinition[];
  /** 作品应用与 Agent 共用宿主，直接注入既有应用入口。 */
  creation?: CreationApplication;
}

/**
 * 正式宿主的有限命令入口：装配各领域服务、分发命令、向界面广播变化。
 * 会话/工具执行仍由原生 SDK 持有；重连读取快照，不重发 prompt。
 */
export class HostApplication {
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly preparing = new Set<string>();
  private cursor = 0;
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();

  private get stopping() {
    return this.shutdown.signal.aborted;
  }

  private readonly options: HostApplicationOptions;
  private readonly settings: AppSettingsStore;
  private readonly works: SessionWorks;
  private readonly skills: HostSkillsService;
  private readonly mcp: HostMcpService;
  private readonly authorizer: ToolAuthorizer;
  private readonly retrieval: HostRetrievalService;
  private readonly images: HostImageGenerationService;
  private readonly sessions: HostSessions;
  private readonly historySearch?: HistorySearch;
  private allowAgentImages: boolean;

  private constructor(
    options: HostApplicationOptions,
    pool: HostSessionPool,
    settings: AppSettingsStore,
    imageConfig: ImageGenerationConfiguration,
    initialAllowAgentImages: boolean
  ) {
    this.options = options;
    this.settings = settings;
    this.allowAgentImages = initialAllowAgentImages;
    this.works = new SessionWorks(options.creation, options.cwd);
    this.skills = new HostSkillsService({
      agentDir: options.agentDir,
      settings,
      resolveWorkFilesDir: async workId => {
        const work = this.works.find(workId);
        if (!work) throw new Error('目标作品不存在');
        return this.works.directory(work);
      }
    });
    this.mcp = new HostMcpService({
      agentDir: options.agentDir,
      defaultGlobalCwd: options.cwd,
      resolveWorkFilesDir: async workId => {
        const work = this.works.find(workId);
        return work ? this.works.directory(work) : null;
      },
      onChange: () => {
        if (!this.stopping) this.emit({ kind: 'mcp' });
      }
    });
    this.authorizer = new ToolAuthorizer({
      rules: settings,
      emit: change => this.emit(change),
      onRulesChanged: () => this.emitSettings(),
      workExists: workId => this.works.find(workId) !== null
    });
    this.retrieval = new HostRetrievalService({
      configuration: options.embeddingConfiguration,
      creation: options.creation,
      emit: change => {
        if (!this.stopping) this.emit(change);
      }
    });
    const generatedDir = options.generatedDir ?? join(dirname(options.sessionDir), 'generated');
    this.images = new HostImageGenerationService({
      config: imageConfig,
      staging: new ImageStagingStore(generatedDir),
      creation: options.creation,
      comfyPollIntervalMs: options.comfyPollIntervalMs,
      onSettingsChanged: view => {
        this.allowAgentImages = view.allowAgent;
        this.sessions.syncImageGenerationPolicy(view.allowAgent);
        if (!this.stopping) this.emit({ kind: 'image-settings', settings: view });
      },
      onStagedChanged: workId => {
        if (!this.stopping) this.emit({ kind: 'staged-images', workId });
      }
    });
    this.sessions = new HostSessions({
      sessionDir: options.sessionDir,
      preparing: this.preparing,
      cwd: options.cwd,
      tools: options.tools,
      creation: options.creation,
      retrieval: this.retrieval,
      images: this.images,
      allowAgentImages: () => this.allowAgentImages,
      pool,
      settings,
      skills: this.skills,
      mcp: this.mcp,
      works: this.works,
      authorizer: this.authorizer,
      emit: change => this.emit(change),
      rememberModel: (model, preset) => this.rememberModel(model, preset),
      onSettingsChanged: () => this.emitSettings()
    });
    if (options.creation)
      this.historySearch = new HistorySearch({
        index: options.creation.sessionIndex,
        files: () => this.sessions.historyFiles(),
        emit: change => {
          if (!this.stopping) this.emit(change);
        }
      });
  }

  static async create(options: HostApplicationOptions): Promise<HostApplication> {
    const settings = await AppSettingsStore.open(options.settingsFile, options.builtinInstructions);
    const imageConfig =
      options.imageGenerationConfiguration ??
      new ImageGenerationConfiguration(join(dirname(options.settingsFile), 'config'));
    const storedImageSettings = await imageConfig.settings();
    return new HostApplication(
      options,
      await HostSessionPool.create(options),
      settings,
      imageConfig,
      storedImageSettings.allowAgent
    );
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: HostChange): void {
    const event = { ...change, cursor: ++this.cursor };
    for (const listener of this.listeners) listener(structuredClone(event));
  }

  private models(): ModelChoice[] {
    return this.options.modelRuntime
      .getAvailableSnapshot()
      .map(({ provider, id, name, input }) => ({ provider, id, name, supportsImages: input.includes('image') }));
  }

  snapshot(): HostState {
    return structuredClone({
      cursor: this.cursor,
      settings: this.settings.view(),
      models: this.models(),
      sessions: this.sessions.views(),
      approvals: this.authorizer.pending(),
      tools: this.sessions.toolNames()
    });
  }

  async execute(command: HostCommand): Promise<unknown> {
    if (this.stopping) throw new Error('Agent 宿主已停止');
    const { creation } = this.options;
    const workId = this.requestWork(command);
    const request =
      workId && creation ? creation.useWork(workId, () => this.dispatch(command)) : this.dispatch(command);
    this.pending.add(request);
    try {
      return await request;
    } finally {
      this.pending.delete(request);
    }
  }

  /** 按作品 ID 或会话句柄绑定目标；历史文件由会话入口解析。关闭会话随时可以执行。 */
  private requestWork(command: HostCommand): string | null {
    if (command.method === 'close' || command.method === 'cancel' || command.method === 'restoreWorkSnapshot')
      return null;
    const { input } = command;
    if (!input) return null;
    if ('workId' in input) return input.workId;
    if ('id' in input && input.id) return this.sessions.find(input.id)?.view.workId ?? null;
    return null;
  }

  private async dispatch(command: HostCommand): Promise<unknown> {
    switch (command.method) {
      case 'state':
        return this.snapshot();
      case 'create':
        return this.sessions.create(command.input);
      case 'open':
        return this.sessions.openFile(command.input.file);
      case 'history':
        return this.sessions.history();
      case 'searchHistory':
        // SAFETY: 正式宿主总是装配作品应用；没有作品应用的只有不涉及会话历史的测试。
        return this.historySearch!.search(command.input.query, command.input.scope);
      case 'viewBranch':
        return this.sessions.viewBranch(command.input.file, command.input.entryId);
      case 'assignSession':
        return this.sessions.assign(command.input.sessionId, command.input.workId);
      case 'prompt':
        return this.startRequest(command.input.id, live =>
          live.prompt(
            command.input.text,
            command.input.editorContext && structuredClone(command.input.editorContext),
            command.input.delivery,
            {
              references: command.input.references && structuredClone(command.input.references),
              attachments: command.input.attachments
            }
          )
        );
      case 'dequeue':
        return this.sessions.live(command.input.id).dequeue(command.input.delivery, command.input.index);
      case 'editMessage':
        return this.startRequest(command.input.id, live =>
          live.editMessage(
            command.input.entryId,
            command.input.text,
            command.input.editorContext && structuredClone(command.input.editorContext),
            command.input.discardPending,
            {
              references: command.input.references && structuredClone(command.input.references),
              attachments: command.input.attachments
            }
          )
        );
      case 'locateAttachment':
        return this.sessions.locateAttachment(command.input.id, command.input.attachmentId);
      case 'switchBranch':
        return this.sessions.live(command.input.id).switchBranch(command.input.leafId, command.input.discardPending);
      case 'cancel':
        return this.sessions.live(command.input.id).stop();
      case 'compact':
        return this.startRequest(command.input.id, live => live.compact());
      case 'dismissError':
        this.sessions.find(command.input.id)?.clearError();
        return;
      case 'close':
        return this.sessions.close(command.input.id);
      case 'deleteSessions':
        return this.sessions.delete(command.input.sessionIds);
      case 'listSessionCleanup':
        return this.sessions.pendingCleanup();
      case 'retrySessionCleanup':
        return { files: await this.sessions.pendingCleanup() };
      case 'trashWork':
        return this.trashWork(command.input);
      case 'purgeWork':
        return this.purgeWork(command.input);
      case 'importWorkPackage':
        return command.input.mode === 'overwrite'
          ? this.replaceWork(command.input.source.workId, '覆盖作品', () => this.importWorkPackage(command.input))
          : this.importWorkPackage(command.input);
      case 'restoreWorkSnapshot':
        return this.replaceWork(command.input.workId, '恢复作品', async () => {
          const restored = await this.options.creation!.execute(command);
          if (!restored.ok) throw new Error(restored.error.message);
          return restored.value;
        });
      case 'approve':
        return this.authorizer.approve(command.input);
      case 'revokeToolPermission':
        await this.settings.revokeToolPermission(command.input.id);
        return this.emitSettings();
      case 'rename':
        return this.sessions.live(command.input.id).rename(command.input.name);
      case 'model': {
        const live = this.sessions.live(command.input.id);
        const model = this.options.modelRuntime.getModel(command.input.model.provider, command.input.model.id);
        if (!model) throw new Error('所选模型不可用');
        // 先记下作者的选择，设置写入失败时不切换。
        await this.rememberModel(command.input.model, live.preset);
        return live.setModel(model);
      }
      case 'instructions':
        return this.sessions.live(command.input.id).setInstructions(normalizeInstructions(command.input.entries));
      case 'mode':
        return this.sessions.live(command.input.id).setMode(normalizeMode(command.input.mode));
      case 'defaultInstructions':
        await this.settings.setDefaultInstructions(command.input.entries, command.input.preset);
        return this.emitSettings();
      case 'namedInstructions':
        await this.settings.saveNamed(command.input);
        return this.emitSettings();
      case 'deleteNamedInstructions':
        await this.settings.deleteNamed(command.input.name);
        return this.emitSettings();
      case 'defaultMode':
        await this.settings.setDefaultMode(command.input.mode);
        return this.emitSettings();
      case 'listSkills':
        return this.skills.list(command.input.workId);
      case 'setSkillEnabled':
        return this.skills.setEnabled(command.input);
      case 'createSkill':
        return this.skills.create(command.input);
      case 'importSkill':
        return this.skills.import(command.input);
      case 'removeSkill':
        return this.skills.remove(command.input);
      case 'sessionSkills':
        return this.skills.sessionItems(this.works.find(this.sessions.view(command.input.id).workId)?.id ?? null);
      case 'getMcpState':
        return this.mcp.getSnapshot(command.input.workId);
      case 'saveMcpConfig':
        return this.mcp.saveConfig(command.input);
      case 'patchMcpServer':
        return this.mcp.patchServer(command.input);
      case 'saveMcpServer':
        return this.mcp.saveServer(command.input);
      case 'deleteMcpServer':
        return this.mcp.deleteServer(command.input);
      case 'resetMcpWorkOverride':
        return this.mcp.resetWorkOverride(command.input);
      case 'reconnectMcpServer':
        return this.mcp.reconnectServer(command.input);
      case 'startMcpSignIn':
        return this.mcp.startSignIn(command.input);
      case 'submitMcpRedirectUrl':
        return this.mcp.submitRedirectUrl(command.input);
      case 'cancelMcpSignIn':
        return this.mcp.cancelSignIn(command.input);
      case 'signOutMcpServer':
        return this.mcp.signOut(command.input);
      case 'providers':
        return this.options.modelConfiguration.list();
      case 'saveProvider': {
        const kept = new Set(command.input.config.models?.map(item => item.id));
        await this.options.modelConfiguration.save(command.input, changed =>
          this.assertIdle(command.input.id, model => changed || !kept.has(model))
        );
        return this.emit({ kind: 'models', models: this.models() });
      }
      case 'deleteProvider':
        await this.options.modelConfiguration.remove(command.input.id, () =>
          this.assertIdle(command.input.id, () => true)
        );
        return this.emit({ kind: 'models', models: this.models() });
      case 'discoverModels':
        return this.options.modelConfiguration.discover(command.input, this.shutdown.signal);
      case 'embeddingSettings':
        return this.retrieval.settings();
      case 'saveEmbeddingSettings':
        return this.retrieval.saveSettings(command.input);
      case 'testEmbedding':
        return this.retrieval.test(command.input, this.shutdown.signal);
      case 'vectorIndex':
        return this.retrieval.status(command.input.workId);
      case 'buildVectorIndex':
        return this.retrieval.build(command.input.workId, command.input.rebuild);
      case 'cancelVectorIndex':
        return this.retrieval.cancel(command.input.workId);
      case 'getImageGenerationSettings':
        return this.images.getSettings();
      case 'saveImageGenerationSettings':
        return this.images.saveSettings(command.input);
      case 'testImageProfile':
        return this.images.testProfile(command.input, this.shutdown.signal);
      case 'generateImageManual':
        return this.images.generateManual(command.input, (sessionId, attachmentId) =>
          this.sessions.locateAttachment(sessionId, attachmentId)
        );
      case 'cancelImageGeneration':
        return this.images.cancelManual(command.input.requestId);
      case 'listStagedImages':
        return this.images.listStaged(command.input.workId);
      case 'locateStagedImage':
        return this.images.locateStaged(command.input.workId, command.input.imageId);
      case 'deleteStagedImage':
        return this.images.deleteStaged(command.input.workId, command.input.imageId);
      case 'clearUnarchivedStagedImages':
        return this.images.clearUnarchivedStaged(command.input.workId);
      case 'saveGeneratedImage':
        return this.images.saveGeneratedImage(command.input, (sessionId, attachmentId) =>
          this.sessions.resolveSessionGeneratedImage(sessionId, attachmentId)
        );
      case 'setSessionImageGeneration':
        return this.sessions.live(command.input.id).setImageGenerationEnabled(command.input.enabled);
    }
  }

  /** 附件准备和历史回退早于 running 事件。这段时间同样不能换连接。 */
  private async startRequest(id: string, run: (live: LiveSession) => Promise<void> | void): Promise<void> {
    const live = this.sessions.live(id);
    const model = live.session.model;
    if (!model || live.view.running) return run(live);
    if (this.preparing.has(id)) throw new Error('会话正在准备请求，请稍后重试');
    // 同一个模型重新取配置，不写入新的切换模型历史。
    live.session.agent.state.model = this.options.modelConfiguration.requestModel(model.provider, model.id);
    this.preparing.add(id);
    try {
      await run(live);
    } finally {
      this.preparing.delete(id);
    }
  }

  private assertIdle(provider: string, affected: (model: string) => boolean): void {
    for (const view of this.sessions.views())
      if ((view.running || this.preparing.has(view.id)) && view.model?.provider === provider && affected(view.model.id))
        throw new Error('模型正在生成内容，请在任务结束后再删除模型或修改连接');
  }

  /** 按会话 id 取原生会话，供平台宿主在命令之外直接使用 SDK 能力；不新建也不取消执行者。 */
  liveSession(id: string): LiveSession['session'] | undefined {
    return this.sessions.find(id)?.session;
  }

  private async rememberModel(model: ModelRef, preset: InstructionPreset): Promise<void> {
    if (await this.settings.setLastModel(model, preset)) this.emitSettings();
  }

  private emitSettings(): void {
    this.emit({ kind: 'settings', settings: this.settings.view() });
  }

  private replaceWork(workId: string, action: string, replace: () => Promise<WorkImportResult>) {
    this.sessions.assertWorkIdle(workId, action);
    return this.options.creation!.replaceWork(workId, async () => {
      // Windows 上 stdio 服务的工作目录会阻止作品目录改名。先断开服务，提交后才关闭会话。
      await Promise.all([this.retrieval.stop(workId), this.mcp.closeWork(workId)]);
      let result: WorkImportResult | undefined;
      try {
        result = await replace();
      } finally {
        if (!result || !('work' in result)) this.mcp.rebindWork(workId);
      }
      if ('work' in result) await this.sessions.closeWork(workId);
      return result;
    });
  }

  private async importWorkPackage(input: ImportWorkPackageInput): Promise<WorkImportResult> {
    const creation = this.options.creation!;
    const imported = await creation.execute({ method: 'importWorkPackage', input });
    if (!imported.ok) {
      if (imported.error.code !== 'work-package-changed') throw new Error(imported.error.message);
      const info = await creation.execute({ method: 'inspectWorkPackage', input: { path: input.path } });
      if (!info.ok) throw new Error(info.error.message);
      return { reconfirm: info.value, files: [] };
    }
    return imported.value;
  }

  private async trashWork(input: { commandId: string; workId: string }) {
    const creation = this.options.creation!;
    this.sessions.assertWorkIdle(input.workId, '删除作品');
    await this.retrieval.stop(input.workId);
    this.images.abortWork(input.workId);
    const trashed = creation.executeAuthor({ method: 'trashWork', input });
    if (!trashed.ok) throw new Error(trashed.error.message);
    await this.sessions.closeWork(input.workId);
    await this.mcp.closeWork(input.workId);
    return trashed.value;
  }

  /** 永久删除作品；其会话目录随作品目录交给平台移入回收站，本机手动生图暂存区直接清理。 */
  private async purgeWork(input: { commandId: string; workId: string }): Promise<{ files: string[] }> {
    this.sessions.assertWorkIdle(input.workId, '永久删除作品');
    await this.retrieval.stop(input.workId);
    this.images.abortWork(input.workId);
    const purged = this.options.creation!.executeAuthor({ method: 'purgeWork', input });
    if (!purged.ok) throw new Error(purged.error.message);
    await this.sessions.closeWork(input.workId);
    await this.images.cleanupWorkStaging(input.workId);
    // 作品目录随后交给平台删除，先结束以它为工作目录的服务进程。
    await this.mcp.closeWork(input.workId, { purgeCredentials: true });
    const workSessionIds = (await this.sessions.history())
      .filter(item => item.workId === input.workId)
      .map(item => item.id);
    if (await this.settings.clearWorkPermissions(input.workId, workSessionIds)) this.emitSettings();
    const sessions = join(this.options.sessionDir, input.workId);
    const exists = await stat(sessions).then(
      () => true,
      () => false
    );
    return { files: exists ? [...purged.value.files, sessions] : purged.value.files };
  }

  async dispose(): Promise<void> {
    this.shutdown.abort();
    this.authorizer.cancelAll();
    this.images.abortAll();
    // 命令只负责启动生成。立即停止已启动的任务，等已接收的命令完成本地读写再释放会话池。
    await Promise.all([Promise.allSettled(this.pending), this.sessions.stop(), this.retrieval.close()]);
    await this.sessions.release();
    await this.mcp.close();
    this.listeners.clear();
  }
}

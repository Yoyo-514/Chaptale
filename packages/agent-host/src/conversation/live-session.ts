import type { AgentSession, AgentSessionEvent, ToolCallEvent, ToolResultEvent } from '@earendil-works/pi-coding-agent';

import type { CreationApplication } from '@chaptale/creation/application';

import { materializeAttachments } from '../attachments/index.ts';
import { prefixMessages, type SessionInstructions, systemPrompt } from '../instructions/instructions.ts';
import type { SessionMcpBridge } from '../mcp/index.ts';
import {
  type AgentInstructions,
  type ChatEntryReference,
  type EditMode,
  type EditorContext,
  generateImageToolName,
  type HostChange,
  type InstructionPreset,
  imageArchivedEntryType,
  imageGenerationPolicyEntryType,
  type MessageAttachmentInput,
  type NestedToolView,
  type QueuedDelivery,
  type QueuedMessage,
  instructionsEntryType,
  modeEntryType,
  type SessionView
} from '../protocol/index.ts';
import type { SessionSkillsState } from '../skills/index.ts';
import { SessionReviewResults, withdrawBranchPendingChanges } from '../work/review-results.ts';
import { workWriteToolNames } from '../work/tools/index.ts';
import { collectArchivedImageMap, messageView, transcriptView } from './message-view.ts';
import { navigateToBranchLeaf, rewindForMessageEdit } from './session-tree.ts';
import { composeToolTargetLookup, previewToolInput, toolResultInfo, toolTargetLookup } from './tool-result-info.ts';
import { decodeUserPrompt, encodeUserPrompt } from './user-prompt.ts';

export interface PromptPayloadOptions {
  references?: readonly ChatEntryReference[];
  attachments?: readonly MessageAttachmentInput[];
}

function dedupeReferences(references?: readonly ChatEntryReference[]): ChatEntryReference[] | undefined {
  if (!references?.length) return undefined;
  const seen = new Set<string>();
  const result: ChatEntryReference[] = [];
  for (const item of references) {
    const key = `${item.workId}\0${item.entryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...item });
  }
  return result.length ? result : undefined;
}

/** 把指令接到 SDK：system 条目经 reload 生效，user/assistant 条目在每次请求时读取。 */
export function instructionCallbacks(applied: SessionInstructions) {
  return {
    systemPrompt: () => systemPrompt(applied.entries),
    prefixMessages: (model: Parameters<typeof prefixMessages>[1]) => prefixMessages(applied.entries, model)
  };
}

/**
 * 可继续对话的会话：发送、取消、修改指令/模式/模型，并把 SDK 事件投影到界面视图。
 * 原生 AgentSession 由会话池持有和释放，这里只负责应用层状态。
 */
export class LiveSession {
  readonly view: SessionView;
  readonly session: AgentSession;
  private readonly applied: SessionInstructions;
  private readonly emit: (change: HostChange) => void;
  private readonly unsubscribe: () => void;
  private cancelled = false;
  private reorderingQueue = false;
  private operation?: Promise<void>;
  private readonly reviewResults?: SessionReviewResults;
  private readonly creation?: CreationApplication;
  private readonly skills?: SessionSkillsState;
  private readonly mcp?: SessionMcpBridge;
  private appliedGuidelines: string;
  private globalAllowImageGeneration: boolean;

  constructor(
    session: AgentSession,
    applied: SessionInstructions,
    mode: EditMode,
    emit: (change: HostChange) => void,
    options: {
      workId: string | null;
      creation?: CreationApplication;
      skills?: SessionSkillsState;
      mcp?: SessionMcpBridge;
      imageGenerationEnabled?: boolean | null;
      globalAllowImageGeneration?: boolean;
    }
  ) {
    this.session = session;
    this.applied = applied;
    this.emit = emit;
    this.creation = options.creation;
    this.skills = options.skills;
    this.mcp = options.mcp;
    this.appliedGuidelines = this.currentGuidelines(options.workId);
    this.globalAllowImageGeneration = options.globalAllowImageGeneration === true;
    const initialTargets = this.toolTargets(mode);
    this.view = {
      id: session.sessionId,
      sessionId: session.sessionId,
      name: session.sessionName,
      file: session.sessionFile!,
      workId: options.workId,
      model: session.model && { provider: session.model.provider, id: session.model.id },
      running: false,
      compacting: false,
      instructions: applied.entries,
      preset: applied.preset,
      mode,
      imageGenerationEnabled: options.imageGenerationEnabled ?? null,
      messages: transcriptView(session.sessionManager, initialTargets),
      queued: []
    };
    this.view.usage = this.usage();
    if (options.creation) this.reviewResults = new SessionReviewResults(session, options.creation);
    this.syncWorkTools();
    this.unsubscribe = session.subscribe(event => this.onEvent(event));
  }

  async prompt(
    text: string,
    context?: EditorContext,
    delivery: QueuedDelivery = 'steer',
    options?: PromptPayloadOptions
  ): Promise<void> {
    const { view } = this;
    const attachmentInputs = options?.attachments ?? [];
    const references = dedupeReferences(options?.references);
    if (!text.trim() && attachmentInputs.length === 0) throw new Error('消息不能为空');
    if (view.compacting) throw new Error('该会话正在运行压缩，请等待结束或停止后再发送');
    if (view.running) {
      // 重载与停止尚未进入可插话的生成阶段，拒收后由界面把该消息标为发送失败。
      if (this.cancelled || !this.session.isStreaming) throw new Error('会话正在启动或停止，请稍后再发送');
      const materialized = await materializeAttachments(view.file, this.session.sessionId, attachmentInputs);
      try {
        this.assertImageSupport(materialized.attachments);
        const encoded = await encodeUserPrompt(text, context, view.workId, this.skills?.currentSkills() ?? [], {
          references,
          attachments: materialized.attachments
        });
        const results = this.reviewResults?.prepare();
        if (results) await this.session.sendCustomMessage(results, { triggerTurn: false, deliverAs: delivery });
        if (delivery === 'followUp') await this.session.followUp(encoded);
        else await this.session.steer(encoded);
      } catch (error) {
        await materialized.rollback();
        throw error;
      }
      return;
    }
    const model = this.session.model;
    if (!model) throw new Error('请先选择模型');
    const runtime = this.session.modelRuntime;
    const hasAuth =
      runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined;
    if (!hasAuth) {
      throw new Error(`未配置供应商“${model.provider}”的 API 密钥，请在模型设置中填写后重试`);
    }
    const materialized = await materializeAttachments(view.file, this.session.sessionId, attachmentInputs);
    let encoded: string;
    let results: ReturnType<SessionReviewResults['prepare']>;
    try {
      this.assertImageSupport(materialized.attachments);
      await this.skills?.refresh();
      encoded = await encodeUserPrompt(text, context, view.workId, this.skills?.currentSkills() ?? [], {
        references,
        attachments: materialized.attachments
      });
      if (this.closing) throw new Error('会话正在关闭');
      results = this.reviewResults?.prepare();
    } catch (error) {
      await materialized.rollback();
      throw error;
    }
    this.launch(async () => {
      if (results) {
        await this.session.sendCustomMessage(results, { triggerTurn: false });
        this.reviewResults!.acknowledge();
      }
      if (!this.cancelled) await this.session.prompt(encoded, { expandPromptTemplates: false });
    });
  }

  private assertImageSupport(attachments: readonly { kind: 'image' | 'file' }[]): void {
    const model = this.session.model;
    if (model && !model.input.includes('image') && attachments.some(item => item.kind === 'image')) {
      throw new Error('当前模型不支持图片，请切换支持读图的模型或移除图片后再发送');
    }
  }

  clearError(): void {
    if (!this.view.error && !this.view.noticeLevel) return;
    delete this.view.error;
    delete this.view.noticeLevel;
    this.emitRunning();
  }

  /** 撤回指定位置的待处理消息并按原序保留其余排队项；已被模型读取时返回 null。 */
  async dequeue(delivery: QueuedDelivery, index: number): Promise<QueuedMessage | null> {
    if (!Number.isInteger(index) || index < 0) return null;
    this.reorderingQueue = true;
    let removedRaw: string | undefined;
    try {
      const { steering, followUp } = this.session.clearQueue();
      const entries = [
        ...steering.map(raw => ({ delivery: 'steer' as const, raw })),
        ...followUp.map(raw => ({ delivery: 'followUp' as const, raw }))
      ];
      if (entries[index]?.delivery === delivery) removedRaw = entries.splice(index, 1)[0]!.raw;
      for (const item of entries) {
        if (item.delivery === 'followUp') await this.session.followUp(item.raw);
        else await this.session.steer(item.raw);
      }
    } finally {
      this.reorderingQueue = false;
      this.syncQueue();
    }
    if (removedRaw === undefined) return null;
    return { delivery, ...decodeUserPrompt(removedRaw) };
  }

  /** 基于目标作者消息在原生会话树原地分叉并重发。 */
  async editMessage(
    entryId: string,
    text: string,
    context?: EditorContext,
    discardPending = false,
    options?: PromptPayloadOptions
  ): Promise<void> {
    const attachmentInputs = options?.attachments ?? [];
    if (!text.trim() && attachmentInputs.length === 0) throw new Error('消息不能为空');
    if (this.view.running || this.view.compacting) throw new Error('请在当前操作结束后再编辑或重发消息');
    const manager = this.session.sessionManager;
    const entry = manager.getEntry(entryId);
    if (!entry || entry.type !== 'message' || entry.message.role !== 'user') throw new Error('目标作者消息不存在');
    const model = this.session.model;
    if (!model) throw new Error('请先选择模型');
    const runtime = this.session.modelRuntime;
    const hasAuth =
      runtime.hasConfiguredAuth(model.provider) || (await runtime.checkAuth(model.provider)) !== undefined;
    if (!hasAuth) {
      throw new Error(`未配置供应商“${model.provider}”的 API 密钥，请在模型设置中填写后重试`);
    }
    // 在撤回待审修改与回退会话树之前先完成附件落盘与读图能力校验，避免校验失败导致分支误回退。
    const materialized = await materializeAttachments(this.view.file, this.session.sessionId, attachmentInputs);
    try {
      this.assertImageSupport(materialized.attachments);
      if (this.creation) {
        withdrawBranchPendingChanges(this.creation, this.session.sessionId, discardPending);
        this.reviewResults?.reset();
      }
      await rewindForMessageEdit(
        this.session,
        entryId,
        { preset: this.preset, entries: this.view.instructions },
        this.view.mode!,
        this.view.imageGenerationEnabled ?? null
      );
      this.syncWorkTools();
      this.view.messages = transcriptView(manager, this.toolTargets());
      this.view.usage = this.usage();
      delete this.view.error;
      delete this.view.noticeLevel;
      this.emit({ kind: 'session', session: this.view });
      await this.prompt(text, context, 'steer', {
        references: options?.references,
        attachments: materialized.attachments.map(item => ({ source: 'existing' as const, attachmentId: item.id }))
      });
    } catch (error) {
      await materialized.rollback();
      throw error;
    }
  }

  /** 切换到原生会话树的另一分支叶子，并落盘记录当前活动分支。 */
  async switchBranch(leafId: string, discardPending = false): Promise<void> {
    if (this.view.running || this.view.compacting) throw new Error('请在当前操作结束后再切换分支');
    const manager = this.session.sessionManager;
    if (!manager.getEntry(leafId)) throw new Error('目标分支节点不存在');
    if (this.creation) {
      withdrawBranchPendingChanges(this.creation, this.session.sessionId, discardPending);
      this.reviewResults?.reset();
    }
    const records = await navigateToBranchLeaf(this.session, leafId);
    if (records.instructions) this.view.instructions = records.instructions.entries;
    if (records.mode) this.view.mode = records.mode;
    this.view.imageGenerationEnabled = records.imageGenerationEnabled ?? null;
    this.syncWorkTools();
    this.view.messages = transcriptView(manager, this.toolTargets());
    this.view.usage = this.usage();
    delete this.view.error;
    delete this.view.noticeLevel;
    this.emit({ kind: 'session', session: this.view });
  }

  private launch(send: () => Promise<void>): void {
    const { view } = this;
    this.cancelled = false;
    view.running = true;
    delete view.error;
    delete view.noticeLevel;
    delete view.retrying;
    this.emitRunning();
    this.operation = (async () => {
      try {
        const guidelines = this.currentGuidelines(view.workId);
        const skillsReload = this.skills?.consumeReload() === true;
        // 修改后的指令、作品写作要求与技能索引在发送前 reload 生效；reload 期间再次修改的留到下一次发送。
        if (this.applied.entries !== view.instructions || this.appliedGuidelines !== guidelines || skillsReload) {
          this.applied.entries = view.instructions;
          this.appliedGuidelines = guidelines;
          await this.session.reload();
          // SDK 重载会重新激活已注册工具，按重载结束时的模式恢复作品工具集合。
          this.syncWorkTools();
        }
        if (!this.cancelled) await send();
      } catch (cause) {
        if (!this.cancelled) {
          view.error = cause instanceof Error ? cause.message : String(cause);
          view.noticeLevel = 'error';
        }
      } finally {
        delete view.retrying;
        view.messages = transcriptView(this.session.sessionManager, this.toolTargets());
        view.queued = this.readQueue();
        this.refreshUsage();
        view.running = false;
        this.emit({ kind: 'session', session: view });
        this.emitRunning();
        try {
          this.reviewResults?.acknowledge();
        } catch (error) {
          view.error = error instanceof Error ? error.message : String(error);
          view.noticeLevel = 'error';
          this.emit({ kind: 'session', session: view });
        }
      }
    })();
  }

  /** 先占用会话，再进入会中止当前运行的 SDK 手动压缩入口。 */
  compact(): void {
    const { view } = this;
    if (view.running) throw new Error('该会话正在运行，请等待结束或停止后再压缩');
    this.cancelled = false;
    view.running = true;
    view.compacting = true;
    delete view.error;
    delete view.noticeLevel;
    delete view.retrying;
    this.emitRunning();
    this.operation = (async () => {
      try {
        await this.session.compact();
      } catch (error) {
        if (!this.cancelled) {
          const reason = error instanceof Error ? error.message : String(error);
          if (reason.includes('Nothing to compact')) {
            view.error = '对话内容较少，暂时无需压缩';
            view.noticeLevel = 'info';
          } else if (reason.includes('Already compacted')) {
            view.error = '对话已压缩，请继续交流后再试';
            view.noticeLevel = 'info';
          } else {
            view.error = `压缩未完成：${reason}`;
            view.noticeLevel = 'error';
          }
        }
      } finally {
        view.running = false;
        view.compacting = false;
        this.refreshUsage();
        this.emitRunning();
      }
    })();
  }

  private closing = false;

  /** 取消当前运行并等待它结束；关闭时也不再启动仍在准备附件的请求。 */
  async stop(closing = false): Promise<void> {
    if (closing) this.closing = true;
    this.cancelled = true;
    this.emit({ kind: 'session', session: this.view });
    await this.session.abort();
    this.session.clearQueue();
    this.syncQueue();
    await this.operation;
  }

  get preset(): InstructionPreset {
    return this.applied.preset;
  }

  /** 记入历史并在下一次发送时生效。 */
  setInstructions(entries: AgentInstructions): void {
    this.session.sessionManager.appendCustomEntry(instructionsEntryType, { preset: this.preset, entries });
    this.view.instructions = entries;
    this.emit({ kind: 'session', session: this.view });
  }

  rename(name: string): void {
    const value = name.trim();
    if (!value) throw new Error('会话名称不能为空');
    this.session.setSessionName(value);
    this.view.name = value;
    this.emit({ kind: 'session', session: this.view });
  }

  /** 切换立即作用于后续作品写入；已开始的单次保存沿用其调用时模式。 */
  setMode(mode: EditMode): void {
    this.session.sessionManager.appendCustomEntry(modeEntryType, { mode });
    this.view.mode = mode;
    this.syncWorkTools();
    this.emit({ kind: 'session', session: this.view });
  }

  /** 设置本会话的 Agent 生图覆写（null 恢复跟随全局设置）。 */
  setImageGenerationEnabled(enabled: boolean | null): void {
    if (enabled !== null && typeof enabled !== 'boolean') {
      throw new Error('会话生图开关必须为布尔值或 null');
    }
    this.session.sessionManager.appendCustomEntry(imageGenerationPolicyEntryType, { enabled });
    this.view.imageGenerationEnabled = enabled;
    this.syncWorkTools();
    this.emit({ kind: 'session', session: this.view });
  }

  /** 全局生图开关变化后同步本会话的声明工具列表。 */
  setGlobalAllowImageGeneration(allow: boolean): void {
    if (this.globalAllowImageGeneration === allow) return;
    this.globalAllowImageGeneration = allow;
    this.syncWorkTools();
  }

  /** 记录会话生成图已归档至资料树，并刷新当前会话消息投影。 */
  markGeneratedImageArchived(attachmentId: string, entryId: string): void {
    this.session.sessionManager.appendCustomEntry(imageArchivedEntryType, { attachmentId, entryId });
    this.view.messages = transcriptView(this.session.sessionManager, this.toolTargets(), {
      running: this.view.running
    });
    this.emit({ kind: 'session', session: this.view });
  }

  /** 讨论模式撤下全部作品写工具；并按当前生效生图策略同步 generate_image 声明状态。 */
  syncWorkTools(): void {
    const active = this.session.getActiveToolNames();
    const allTools = this.session.getAllTools();
    const allowImageGen = this.view.imageGenerationEnabled ?? this.globalAllowImageGeneration;
    let next =
      this.view.mode === 'discuss'
        ? active.filter(name => !workWriteToolNames.has(name))
        : [
            ...new Set([
              ...active,
              ...allTools
                .filter(tool => workWriteToolNames.has(tool.name) && tool.exposure !== 'deferred')
                .map(tool => tool.name)
            ])
          ];

    const hasImageTool = allTools.some(tool => tool.name === generateImageToolName);
    if (hasImageTool) {
      next = allowImageGen
        ? [...new Set([...next, generateImageToolName])]
        : next.filter(name => name !== generateImageToolName);
    }

    // 每次请求前都会校正，没有变化时不让 pi 重建提示词。
    const changed = next.length !== active.length || next.some((name, index) => name !== active[index]);
    if (changed) this.session.setActiveToolsByName(next);
  }

  async setModel(model: Parameters<AgentSession['setModel']>[0]): Promise<void> {
    if (this.view.running) throw new Error('请在当前请求结束后切换模型');
    await this.session.setModel(model);
    this.view.model = { provider: model.provider, id: model.id };
    this.view.usage = this.usage();
    this.emit({ kind: 'session', session: this.view });
  }

  /** 停止转发事件；原生会话由会话池释放。 */
  detach(): void {
    this.unsubscribe();
  }

  private currentGuidelines(workId: string | null): string {
    if (!workId || !this.creation) return '';
    const result = this.creation.executeAuthor({ method: 'readWritingGuidelines', input: { workId } });
    return result.ok ? result.value.trim() : '';
  }

  private readQueue(): QueuedMessage[] {
    return [
      ...this.session.getSteeringMessages().map(raw => ({ delivery: 'steer' as const, ...decodeUserPrompt(raw) })),
      ...this.session.getFollowUpMessages().map(raw => ({ delivery: 'followUp' as const, ...decodeUserPrompt(raw) }))
    ];
  }

  private syncQueue(): void {
    this.view.queued = this.readQueue();
    this.emit({ kind: 'queue', id: this.view.id, queued: this.view.queued });
  }

  private emitRunning(): void {
    const { id, running, compacting, error, noticeLevel, retrying } = this.view;
    this.emit({ kind: 'running', id, running, compacting, error, noticeLevel, retrying });
  }

  private usage() {
    const { tokens, contextUsage } = this.session.getSessionStats();
    return {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      context: contextUsage
    };
  }

  private refreshUsage(): void {
    this.view.usage = this.usage();
    this.emit({ kind: 'usage', id: this.view.id, usage: this.view.usage });
  }

  private findToolCall(id: string, nested = false) {
    for (let index = this.view.messages.length - 1; index >= 0; index--) {
      const message = this.view.messages[index];
      const tool = message.tools.find(call => call.id === id || (nested && id.startsWith(`${call.id}/`)));
      if (tool) return { index, message, tool };
    }
    return undefined;
  }

  /** 只投影 SDK 生命周期；调用、授权、调度和最终嵌套记录仍由 SDK 负责。 */
  toolActivity(event: ToolCallEvent | ToolResultEvent): void {
    if (!event.parentToolCallId) return;
    const parent = this.findToolCall(event.parentToolCallId, true);
    if (!parent || this.view.messages.slice(parent.index + 1).some(message => message.toolCallId === parent.tool.id))
      return;
    const calls = (parent.tool.nestedTools ??= []);
    let call: NestedToolView;
    if (event.type === 'tool_call') {
      call = {
        id: event.toolCallId,
        name: event.toolName,
        preview: previewToolInput(event.input),
        status: 'running',
        info: this.toolTargets()?.(event.input, event.toolName)
      };
      calls.push(call);
    } else {
      call = calls.find(item => item.id === event.toolCallId)!;
      const info = toolResultInfo(event.details ?? event.structuredContent) ?? call.info;
      call.status = event.isError ? 'error' : 'ok';
      call.info = info;
      if (event.isError)
        call.error =
          info?.error ??
          event.content
            .filter(block => block.type === 'text')
            .map(block => block.text)
            .join('\n');
    }
    this.emit({ kind: 'tool', id: this.view.id, index: parent.index, parentCallId: parent.tool.id, call });
  }

  private toolTargets(mode = this.view.mode!) {
    return composeToolTargetLookup(
      this.creation && toolTargetLookup(this.creation, this.session.sessionId, mode),
      this.skills &&
        ((input, toolName) => this.skills!.matchToolTarget(this.session.sessionManager.getCwd(), toolName, input)),
      this.mcp &&
        ((input, toolName) => {
          const call = toolName === undefined ? undefined : this.mcp!.describeCall(toolName, input);
          return call && { ...(call.server && { mcpServer: call.server }), mcpTool: call.tool };
        })
    );
  }

  private onEvent(event: AgentSessionEvent): void {
    const { view } = this;
    // 原生 system 消息记录提示词分段与工具清单，transcriptView 不显示它们；运行中同样跳过，下标才与落盘记录一致。
    if ((event.type === 'message_start' || event.type === 'message_end') && event.message.role === 'system') return;
    if (event.type === 'message_start') {
      if (event.message.role === 'assistant') {
        if (view.retrying) {
          delete view.retrying;
          this.emitRunning();
        }
        const persisted = transcriptView(this.session.sessionManager, this.toolTargets(), { running: view.running });
        const prevIndex = view.messages.length - 1;
        if (prevIndex >= 0 && persisted[prevIndex]?.role === 'user') {
          view.messages[prevIndex] = persisted[prevIndex]!;
          this.emit({ kind: 'message', id: view.id, index: prevIndex, message: persisted[prevIndex]! });
        }
      }
      const message = messageView(
        event.message,
        this.toolTargets(),
        collectArchivedImageMap(this.session.sessionManager)
      );
      if (event.message.role === 'toolResult') {
        const parent = this.findToolCall(event.message.toolCallId);
        if (parent) delete parent.tool.nestedTools;
      }
      const index = view.messages.push(message) - 1;
      this.emit({ kind: 'message', id: view.id, index, message });
    } else if (event.type === 'message_update') {
      const delta = event.assistantMessageEvent;
      if (delta.type !== 'text_delta' && delta.type !== 'thinking_delta') return;
      const index = view.messages.length - 1;
      const field = delta.type === 'text_delta' ? 'text' : 'thinking';
      view.messages[index][field] += delta.delta;
      this.emit({ kind: 'delta', id: view.id, index, field, text: delta.delta });
    } else if (event.type === 'message_end') {
      const index = view.messages.length - 1;
      const message = messageView(
        event.message,
        this.toolTargets(),
        collectArchivedImageMap(this.session.sessionManager)
      );
      view.messages[index] = message;
      this.emit({ kind: 'message', id: view.id, index, message });
    } else if (event.type === 'turn_end') {
      // message_end 早于 SDK 持久化；一轮结束时消息与工具结果已写入 JSONL。
      this.refreshUsage();
    } else if (event.type === 'queue_update') {
      if (this.reorderingQueue) return;
      view.queued = [
        ...event.steering.map(raw => ({ delivery: 'steer' as const, ...decodeUserPrompt(raw) })),
        ...event.followUp.map(raw => ({ delivery: 'followUp' as const, ...decodeUserPrompt(raw) }))
      ];
      this.emit({ kind: 'queue', id: view.id, queued: view.queued });
    } else if (event.type === 'auto_retry_start') {
      view.retrying = {
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        errorMessage: event.errorMessage
      };
      if (this.cancelled) this.session.abortRetry();
      this.emitRunning();
    } else if (event.type === 'auto_retry_end') {
      delete view.retrying;
      this.emitRunning();
    } else if (event.type === 'entry_appended' && event.entry.type === 'context_edit') {
      view.messages = transcriptView(this.session.sessionManager, this.toolTargets(), { running: view.running });
      this.emit({ kind: 'session', session: view });
    } else if (event.type === 'compaction_start') {
      view.compacting = true;
      // cancel 可能发生在 compact() 内部的首次 await 与控制器创建之间。
      if (this.cancelled) this.session.abortCompaction();
      this.emitRunning();
    } else if (event.type === 'compaction_end') {
      view.compacting = false;
      if (event.result) {
        // 压缩前的对话保留显示并标记，总结插在记录位置。
        view.messages = transcriptView(this.session.sessionManager, this.toolTargets(), { running: view.running });
      }
      view.usage = this.usage();
      this.emit({ kind: 'session', session: view });
    }
  }
}

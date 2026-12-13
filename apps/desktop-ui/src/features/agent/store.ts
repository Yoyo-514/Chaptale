import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch } from 'vue';

import type {
  ChatEntryReference,
  EditMode,
  EditorContext,
  HistoryItem,
  HostCommands,
  HostEvent,
  HostState,
  InstructionPreset,
  InstructionSelection,
  MessageAttachmentInput,
  ModelChoice,
  ModelRef,
  QueuedDelivery
} from '@chaptale/agent-host/protocol';
import type { CleanupFailure, SessionState } from '@chaptale/creation/contracts';

import { requestCreation, useCreationStore } from '@/features/creation';
import { useWorkbenchStore } from '@/features/workbench';
import { getDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { useHistorySearchStore } from './history-search';
import { useImageGenerationStore } from './images/store';
import {
  captureBrowserFile,
  draftFromExistingAttachment,
  draftFromSelectedFile,
  readAttachmentInput,
  revokeDraftAttachments,
  toOutgoingAttachment,
  toPlainAttachmentInputs,
  useComposerAttachments,
  type ComposerAttachment
} from './session/attachments';
import { chapterExtractionPrompt } from './session/chapter-extraction';
import { applyHostEvent } from './session/host-events';
import { type SessionEntry, sessionEntries, sessionTitle } from './session/list';
import {
  enqueueMessage,
  pruneOutgoingMessages,
  releaseOutgoingPreviews,
  type OutgoingMessage,
  type OutgoingMessagePayload,
  unsentMessages
} from './session/outgoing';
import { useComposerQuotes } from './session/quotes';
import { entryReference, toPlainEntryReferences, useComposerReferences } from './session/references';
import { formatSkillPrompt } from './skills';
import { useVectorIndexStore } from './vector-index';

export type { DraftAttachment } from './session/attachments';
export type { OutgoingMessage } from './session/outgoing';
export type { SessionEntry } from './session/list';

export interface EditorContextSource {
  prepare(
    sessionId: string | null,
    quoted?: EditorContext,
    references?: readonly ChatEntryReference[]
  ): Promise<{ ok: boolean; context?: EditorContext; references?: ChatEntryReference[] }>;
}

/** 点击已发送消息中的 `@` 作品条目芯片时的打开能力，由布局层统一装配，避免 agent 与 explorer 互相导入。 */
export interface ReferencedEntryOpener {
  canOpen(reference: ChatEntryReference, sessionId: string | null): boolean;
  open(reference: ChatEntryReference, sessionId: string | null): Promise<void> | void;
}

interface SendDraft {
  text: string;
  quote?: EditorContext;
  references: ChatEntryReference[];
  attachments: ComposerAttachment[];
  delivery: QueuedDelivery;
  /** 保存确认完成后，读图失败重试也沿用第一次发送的选区与引用。 */
  prepared?: Pick<OutgoingMessagePayload, 'editorContext' | 'references'>;
}

interface FailedDraft {
  key: string;
  draft: SendDraft;
  error: string;
}

/** 界面只持有快照、草稿和查看位置；原生会话由宿主持有。 */
export const useAgentStore = defineStore('agent', () => {
  const creation = useCreationStore();
  const state = ref<HostState>();
  const catalog = ref<SessionState>({ selections: [] });
  const scope = ref<string | null>(creation.workId);
  const creatingKeys = shallowReactive(new Set<string>());
  const preparingKeys = shallowReactive(new Set<string>());
  const failures = shallowReactive(new Map<string, FailedDraft[]>());
  const connected = ref(false);
  const connecting = ref(false);
  const error = ref('');
  const activeId = ref<string>();
  const drafts = ref<Record<string, string>>({});
  const outgoing = ref<Record<string, OutgoingMessage[]>>({});
  const composeInstructions = shallowRef<InstructionSelection>();
  const composePreset = computed<InstructionPreset>(() =>
    typeof composeInstructions.value === 'object' ? composeInstructions.value.preset : 'writer'
  );
  const draftModels = ref<Partial<Record<InstructionPreset, ModelRef>>>({});
  const selectedModel = computed({
    get: () => draftModels.value[composePreset.value],
    set: (model: ModelRef | undefined) => {
      draftModels.value[composePreset.value] = model;
    }
  });
  const composeMode = ref<EditMode>();
  const history = ref<HistoryItem[]>([]);
  const deleteFailures = ref<HostCommands['deleteSessions']['output']['failures']>([]);
  const sessionCleanup = ref<CleanupFailure[]>([]);
  const cleaningSessions = ref(false);
  const editorContextSource = shallowRef<EditorContextSource>();
  function setEditorContextSource(source: EditorContextSource | undefined) {
    editorContextSource.value = source;
  }
  const entryOpener = shallowRef<ReferencedEntryOpener>();
  function setEntryOpener(opener: ReferencedEntryOpener | undefined) {
    entryOpener.value = opener;
  }
  function canOpenReference(reference: ChatEntryReference, sessionId: string | null = active.value?.sessionId ?? null) {
    return entryOpener.value?.canOpen(reference, sessionId) ?? false;
  }
  async function openReference(
    reference: ChatEntryReference,
    sessionId: string | null = active.value?.sessionId ?? null
  ) {
    await entryOpener.value?.open(reference, sessionId);
  }
  const active = computed(() => state.value?.sessions.find(session => session.id === activeId.value));
  const activeOutgoing = computed(() => (active.value ? unsent(active.value.id) : []));
  const draftKind = ref<'new' | 'review'>('new');
  const draftKey = computed(() => activeId.value ?? `${draftKind.value}:${scope.value ?? ''}`);
  const creating = computed(() => creatingKeys.has(draftKey.value));
  const preparing = computed(() => preparingKeys.has(draftKey.value));
  const failedDrafts = computed(() => failures.get(draftKey.value) ?? []);
  const currentReviewId = computed(() => {
    const session = active.value;
    if (session?.preset === 'editor' && session.workId === creation.workId && !session.readonly) return session.id;
  });
  const quotes = useComposerQuotes(draftKey);
  const references = useComposerReferences(draftKey);
  const attachments = useComposerAttachments(draftKey);
  const currentModelRef = computed(() => (active.value ? active.value.model : selectedModel.value));
  const currentModelChoice = computed<ModelChoice | undefined>(() => {
    const model = currentModelRef.value;
    if (!model) return undefined;
    return state.value?.models.find(item => item.provider === model.provider && item.id === model.id);
  });
  const supportsImages = computed<boolean | undefined>(() =>
    currentModelChoice.value ? currentModelChoice.value.supportsImages === true : undefined
  );
  const hasImageAttachments = computed(() => attachments.current.value.some(item => item.kind === 'image'));
  /** 当前明确选中了不支持图片的已配置模型且草稿含图片附件时，发送前直接拦截提示。 */
  const imageAttachmentBlocked = computed(() => hasImageAttachments.value && supportsImages.value === false);
  const entries = computed(() => sessionEntries(history.value, state.value?.sessions ?? [], owner));
  const recent = computed(() => entries.value.filter(entry => entry.workId === scope.value).slice(0, 5));
  const draft = computed({
    get: () => drafts.value[draftKey.value] ?? '',
    set: (text: string) => {
      drafts.value[draftKey.value] = text;
    }
  });
  // 查看请求防止迟到的打开结果抢回界面；每个范围的选择版本保留用户的后续选择。
  let viewVersion = 0;
  const choices = new Map<string | null, number>();
  function choose(workId: string | null): number {
    const version = (choices.get(workId) ?? 0) + 1;
    choices.set(workId, version);
    return version;
  }
  // 归属由宿主按历史文件所在目录给出；打开的会话以视图为准。
  const owners = computed(() => {
    const map = new Map<string, string | null>(history.value.map(item => [item.id, item.workId]));
    for (const session of state.value?.sessions ?? [])
      if (session.sessionId) map.set(session.sessionId, session.workId);
    return map;
  });
  function owner(sessionId: string | null): string | null {
    return sessionId === null ? null : (owners.value.get(sessionId) ?? null);
  }
  async function remember(workId: string | null, sessionId: string | null) {
    catalog.value = await requestCreation('selectSession', { workId, sessionId });
  }
  /** 新草稿与切换预设共用同一个入口。命名指令仍使用创作搭档的模型记忆。 */
  function selectInstructions(selection?: InstructionSelection) {
    composeInstructions.value = selection;
    const editor = composePreset.value === 'editor';
    const settings = state.value?.settings;
    composeMode.value = editor ? 'discuss' : settings?.defaultMode;
    const last = editor ? settings?.lastEditorModel : settings?.lastModel;
    if (last) {
      selectedModel.value = state.value!.models.some(item => item.provider === last.provider && item.id === last.id)
        ? { ...last }
        : undefined;
    }
  }
  async function changeScope(workId: string | null) {
    const version = ++viewVersion;
    scope.value = workId;
    activeId.value = undefined;
    draftKind.value = 'new';
    selectInstructions();
    if (!connected.value) return;
    await perform(async () => {
      const selected = catalog.value.selections.find(item => item.workId === workId)?.sessionId;
      if (!selected) return;
      const live = state.value!.sessions.find(session => session.sessionId === selected);
      if (live) {
        activeId.value = live.id;
        return;
      }
      const item = history.value.find(candidate => candidate.id === selected);
      if (!item) throw new Error('上次选中的会话历史未找到，请在历史列表中选择其他会话');
      const id = await getDesktopApi().agentHost.request('open', { file: item.file });
      if (version === viewVersion) activeId.value = id;
    });
  }
  let connection: Promise<void> | undefined;
  let offEvents: (() => void) | undefined;
  let offDisconnected: (() => void) | undefined;

  function apply(event: HostEvent) {
    applyHostEvent(state.value!, event);
    if (event.kind === 'message' || event.kind === 'session') {
      const id = event.kind === 'session' ? event.session.id : event.id;
      const list = outgoing.value[id];
      const target = state.value?.sessions.find(item => item.id === id);
      if (list?.length && target) {
        const next = pruneOutgoingMessages(target, list);
        if (next.length !== list.length) outgoing.value[id] = next;
      }
    }
    if (event.kind === 'closed') {
      const list = outgoing.value[event.id];
      if (list?.length) {
        releaseOutgoingPreviews(list);
        delete outgoing.value[event.id];
      }
    }
    if (event.kind === 'vector-index') useVectorIndexStore().apply(event.status);
    if (event.kind === 'history-index') useHistorySearchStore().building = event.building;
    if (event.kind === 'image-settings') useImageGenerationStore().applySettings(event.settings);
    if (event.kind === 'staged-images') useImageGenerationStore().handleStagedChanged(event.workId);
  }

  function connect(): Promise<void> {
    if (connected.value) return Promise.resolve();
    if (connection) return connection;
    connecting.value = true;
    connected.value = false;
    error.value = '';
    offEvents?.();
    offDisconnected?.();
    const client = getDesktopApi().agentHost;
    const buffered: HostEvent[] = [];
    let syncing = true;
    // 先订阅再取快照，期间事件按游标补上；查看不会重发请求或新建会话。
    offEvents = client.subscribe(event => (syncing ? buffered.push(event) : apply(event)));
    offDisconnected = client.onDisconnected(message => {
      connected.value = false;
      error.value = message;
    });
    connection = Promise.all([
      client.request('state', undefined),
      requestCreation('readSessionState', {}),
      client.request('history', undefined)
    ])
      .then(async ([snapshot, ownership, items]) => {
        state.value = snapshot;
        catalog.value = ownership;
        history.value = items;
        for (const event of buffered) apply(event);
        syncing = false;
        connected.value = true;
        await changeScope(scope.value);
      })
      .catch(cause => {
        error.value = toErrorMessage(cause);
      })
      .finally(() => {
        connecting.value = false;
        connection = undefined;
      });
    return connection;
  }

  async function perform(operation: () => Promise<unknown>): Promise<boolean> {
    error.value = '';
    try {
      await operation();
      return true;
    } catch (cause) {
      error.value = toErrorMessage(cause);
      return false;
    }
  }

  async function dismissError() {
    error.value = '';
    const id = activeId.value;
    const target = id ? state.value?.sessions.find(item => item.id === id) : undefined;
    if (target && (target.error || target.noticeLevel)) {
      delete target.error;
      delete target.noticeLevel;
      if (connected.value) {
        await getDesktopApi()
          .agentHost.request('dismissError', { id: target.id })
          .catch(() => undefined);
      }
    }
  }

  async function select(id: string) {
    ++viewVersion;
    const session = state.value!.sessions.find(item => item.id === id)!;
    const workId = owner(session.sessionId);
    choose(workId);
    scope.value = workId;
    activeId.value = id;
    return perform(() => remember(workId, session.sessionId));
  }

  function newDraft(independent = false) {
    return startDraft(independent ? null : creation.workId);
  }

  function startDraft(workId: string | null, chapter?: ChatEntryReference) {
    ++viewVersion;
    choose(workId);
    scope.value = workId;
    activeId.value = undefined;
    // 同一作品的送审草稿与普通新对话分别保存文本、选区、引用和附件。
    draftKind.value = chapter ? 'review' : 'new';
    selectInstructions(chapter ? { preset: 'editor' } : undefined);
    if (chapter) addReviewChapter(chapter);
    return perform(() => remember(workId, null));
  }

  function addReviewChapter(chapter: ChatEntryReference) {
    references.add(chapter);
    if (!draft.value.trim())
      draft.value = '请独立审读引用的章节，指出最影响阅读体验的问题，结合原文说明原因和修改建议。';
  }

  async function prepareReview(entryId: string, appendTo?: string) {
    const workId = creation.workId!;
    const chapter = entryReference(
      workId,
      creation.entries.find(entry => entry.id === entryId)!
    );
    useWorkbenchStore().showAgent();
    await connect();
    if (!connected.value || creation.workId !== workId) return;
    if (appendTo) {
      if (appendTo === currentReviewId.value) addReviewChapter(chapter);
    } else {
      await startDraft(workId, chapter);
    }
  }

  function captureSession() {
    const workId = scope.value;
    const { provider, id } = selectedModel.value!;
    return {
      key: draftKey.value,
      version: viewVersion,
      choice: choose(workId),
      input: { model: { provider, id }, workId, instructions: composeInstructions.value, mode: composeMode.value! }
    };
  }

  async function createSession({ key, version, choice, input }: ReturnType<typeof captureSession>) {
    creatingKeys.add(key);
    try {
      const id = await getDesktopApi().agentHost.request('create', input);
      if (choices.get(input.workId) === choice) await remember(input.workId, id);
      else catalog.value = await requestCreation('readSessionState', {});
      // 首条消息已经取走，随新会话迁移的是作者在等待期间继续写的下一条。
      drafts.value[id] = drafts.value[key] ?? '';
      delete drafts.value[key];
      quotes.migrate(key, id);
      references.migrate(key, id);
      attachments.migrate(key, id);
      const failed = failures.get(key);
      if (failed) {
        failures.set(id, failed);
        failures.delete(key);
      }
      if (version === viewVersion) activeId.value = id;
      return id;
    } finally {
      creatingKeys.delete(key);
    }
  }

  async function create(): Promise<string | undefined> {
    let id: string | undefined;
    await perform(async () => {
      id = await createSession(captureSession());
    });
    return id;
  }

  /** 打开系统文件选择器添加附件，单文件体积或数量超限时报错并保留原草稿。 */
  async function pickAttachments() {
    const key = draftKey.value;
    const pick = getDesktopApi().agentHost.selectAttachments;
    if (!pick) return;
    error.value = '';
    try {
      const picked = await pick();
      if (!picked?.length) return;
      const result = attachments.add(picked.map(draftFromSelectedFile), key);
      if (!result.ok) error.value = result.error;
    } catch (cause) {
      error.value = toErrorMessage(cause);
    }
  }

  /** 将拖入或粘贴的浏览器 File 列表加入当前草稿附件。 */
  async function addBrowserFiles(files: readonly File[], fallbackBaseName = '粘贴图片') {
    if (!files.length) return;
    error.value = '';
    const pathForFile = getDesktopApi().agentHost.pathForFile;
    const built: ComposerAttachment[] = [];
    try {
      for (const file of files) built.push(captureBrowserFile(file, pathForFile, fallbackBaseName));
      const result = attachments.add(built);
      if (!result.ok) error.value = result.error;
    } catch (cause) {
      revokeDraftAttachments(built);
      error.value = toErrorMessage(cause);
    }
  }

  function hasDraft(key: string) {
    return Boolean(drafts.value[key] || quotes.has(key) || references.has(key) || attachments.has(key));
  }

  function restoreDraft(key: string, item: SendDraft) {
    drafts.value[key] = item.text;
    if (item.quote) quotes.set(item.quote, key);
    references.addMany(item.references, key);
    attachments.add(item.attachments, key);
  }

  // 准备阶段的失败仍持有本机 File，不能当作已交给宿主的消息直接重发。
  function returnDraft(key: string, item: SendDraft, reason?: string) {
    if (!hasDraft(key)) {
      restoreDraft(key, item);
      if (reason && key === draftKey.value) error.value = reason;
      return;
    }
    const failed = { key: crypto.randomUUID(), draft: item, error: reason ?? '未完成发送前的保存' };
    failures.set(key, [...(failures.get(key) ?? []), failed]);
  }

  function takeFailedDraft(item: FailedDraft) {
    const remaining = failedDrafts.value.filter(failed => failed.key !== item.key);
    if (remaining.length) failures.set(draftKey.value, remaining);
    else failures.delete(draftKey.value);
    return item.draft;
  }

  function takeDraft(delivery: QueuedDelivery): SendDraft {
    const item = {
      text: draft.value,
      quote: quotes.current.value,
      references: toPlainEntryReferences(references.current.value),
      attachments: attachments.take(),
      delivery
    };
    draft.value = '';
    quotes.clear();
    references.clear();
    return item;
  }

  function send(delivery: QueuedDelivery = 'steer') {
    return sendDraft(delivery);
  }

  async function sendDraft(source: QueuedDelivery | FailedDraft) {
    const session = active.value;
    if (preparing.value || creating.value || session?.compacting) return;
    const fresh = typeof source === 'string';
    if (fresh && !draft.value.trim() && !attachments.current.value.length) return;
    if (!session && !selectedModel.value) {
      error.value = '请先选择模型';
      return;
    }
    const imageBlocked = fresh
      ? imageAttachmentBlocked.value
      : supportsImages.value === false && source.draft.attachments.some(file => file.kind === 'image');
    if (imageBlocked) {
      error.value = '当前模型不支持图片，请切换支持读图的模型或移除图片附件';
      return;
    }
    const key = draftKey.value;
    const item = fresh ? takeDraft(source) : takeFailedDraft(source);
    const target = session ? session.id : captureSession();
    preparingKeys.add(key);
    error.value = '';
    try {
      if (!item.prepared) {
        const prepared = editorContextSource.value
          ? await editorContextSource.value.prepare(session?.sessionId ?? null, item.quote, item.references)
          : { ok: true, context: item.quote, references: item.references };
        if (!prepared.ok) return returnDraft(key, item);
        item.prepared = { editorContext: prepared.context, references: prepared.references };
      }
      const inputs: MessageAttachmentInput[] = [];
      const previews: Record<string, string> = {};
      const owned: string[] = [];
      for (const attachment of item.attachments) {
        inputs.push(await readAttachmentInput(attachment));
        if (attachment.previewUrl)
          previews[attachment.existingAttachmentId ?? attachment.localId] = attachment.previewUrl;
        if (attachment.ownsPreviewUrl && attachment.previewUrl) owned.push(attachment.previewUrl);
      }
      const id = typeof target === 'string' ? target : await createSession(target);
      const live = liveSession(id);
      if (!live) return returnDraft(key, item, '原会话已关闭');
      // 消息交给宿主后由 outgoing 管理重试与预览释放，准备状态不覆盖模型生成阶段。
      return dispatch(id, {
        text: item.text.trim(),
        ...item.prepared,
        attachments: item.attachments.map(toOutgoingAttachment),
        attachmentPreviews: Object.keys(previews).length ? previews : undefined,
        attachmentInputs: inputs,
        ownedPreviewUrls: owned.length ? owned : undefined,
        delivery: live.running ? item.delivery : undefined
      });
    } catch (cause) {
      returnDraft(key, item, toErrorMessage(cause));
    } finally {
      preparingKeys.delete(key);
    }
  }

  /** 提取本章交代的资料、事件与关系：新建归属当前作品的审阅模式会话，发送作者可见的指令。 */
  async function extractChapter(chapter: { id: string; title: string }) {
    useWorkbenchStore().showAgent();
    await newDraft();
    composeMode.value = 'review';
    draft.value = chapterExtractionPrompt(chapter);
    await send();
  }
  /** 把编辑器选区挂到输入框上方，并切到会话视图。 */
  function quoteToChat(context: EditorContext) {
    useWorkbenchStore().showAgent();
    quotes.set(context);
  }

  function liveSession(id: string) {
    return state.value!.sessions.find(item => item.id === id)!;
  }
  function unsent(id: string) {
    return unsentMessages(liveSession(id), outgoing.value[id]);
  }
  /** 先显示消息再请求；宿主拒收时保留消息并标记失败，供作者重试或移除。 */
  async function dispatch(id: string, payload: OutgoingMessagePayload) {
    // 重试消息来自响应式待发列表，同样按纯契约生成本次请求自己的数据，不带 Vue 代理。
    const capturedContext =
      payload.editorContext && (JSON.parse(JSON.stringify(payload.editorContext)) as EditorContext);
    const capturedReferences = payload.references?.length ? toPlainEntryReferences(payload.references) : undefined;
    const capturedInputs = payload.attachmentInputs?.length
      ? toPlainAttachmentInputs(payload.attachmentInputs)
      : undefined;
    const { message, list } = enqueueMessage(liveSession(id), outgoing.value[id] ?? [], {
      ...payload,
      editorContext: capturedContext,
      references: capturedReferences,
      attachmentInputs: capturedInputs
    });
    outgoing.value[id] = list;
    try {
      await getDesktopApi().agentHost.request('prompt', {
        id,
        text: payload.text,
        editorContext: capturedContext,
        ...(capturedReferences && { references: capturedReferences }),
        ...(capturedInputs && { attachments: capturedInputs }),
        ...(payload.delivery && { delivery: payload.delivery })
      });
      if (payload.delivery) {
        const current = outgoing.value[id] ?? [];
        const removed = current.find(item => item.key === message.key);
        if (removed) releaseOutgoingPreviews([removed]);
        outgoing.value[id] = current.filter(item => item.key !== message.key);
      }
    } catch (cause) {
      const failed = outgoing.value[id].find(item => item.key === message.key);
      if (failed) {
        failed.queuedInflight = false;
        failed.error = toErrorMessage(cause);
      }
    }
  }
  function discardOutgoing(key: string) {
    const id = activeId.value!;
    const current = outgoing.value[id] ?? [];
    const target = current.find(item => item.key === key);
    if (target) releaseOutgoingPreviews([target]);
    outgoing.value[id] = current.filter(item => item.key !== key);
  }
  function retryOutgoing(key: string) {
    const id = activeId.value!;
    const target = outgoing.value[id].find(item => item.key === key)!;
    // 预览 URL 所有权直接移交给重发消息，不提前 revoke。
    outgoing.value[id] = outgoing.value[id].filter(item => item.key !== key);
    const queuing = liveSession(id).running ? (target.delivery ?? 'steer') : undefined;
    return dispatch(id, {
      text: target.text,
      editorContext: target.editorContext,
      references: target.references,
      attachments: target.attachments,
      attachmentPreviews: target.attachmentPreviews,
      attachmentInputs: target.attachmentInputs,
      ownedPreviewUrls: target.ownedPreviewUrls,
      delivery: queuing
    });
  }

  /** 撤回尚未被模型读取的排队消息，并把正文、选区引用、`@` 引用与附件填回输入框供作者修改。 */
  async function recallQueued(delivery: QueuedDelivery, index: number) {
    const id = activeId.value;
    if (!id) return;
    await perform(async () => {
      const removed = await getDesktopApi().agentHost.request('dequeue', { id, delivery, index });
      if (!removed) return;
      const restored = formatSkillPrompt(removed.text, removed.skill);
      const existing = drafts.value[id]?.trim() ?? '';
      if (restored) drafts.value[id] = existing ? `${restored}\n${existing}` : restored;
      if (removed.references?.length) references.addMany(removed.references, id);
      if (removed.attachments?.length) {
        const result = attachments.add(removed.attachments.map(draftFromExistingAttachment), id);
        if (!result.ok) error.value = result.error;
      }
      if (removed.editorContext?.selection && !quotes.has(id)) quotes.set(removed.editorContext, id);
      else if (draftKey.value === id) quotes.focus();
    });
  }

  function editMessage(
    entryId: string,
    text: string,
    context?: EditorContext,
    discardPending = false,
    options?: { references?: ChatEntryReference[]; attachments?: MessageAttachmentInput[] }
  ) {
    const id = activeId.value!;
    const capturedContext = context && (JSON.parse(JSON.stringify(context)) as EditorContext);
    const capturedReferences = options?.references?.length ? toPlainEntryReferences(options.references) : undefined;
    const capturedAttachments = options?.attachments?.length ? toPlainAttachmentInputs(options.attachments) : undefined;
    return perform(() =>
      getDesktopApi().agentHost.request('editMessage', {
        id,
        entryId,
        text,
        editorContext: capturedContext,
        ...(capturedReferences && { references: capturedReferences }),
        ...(capturedAttachments && { attachments: capturedAttachments }),
        discardPending
      })
    );
  }

  function switchBranch(leafId: string, discardPending = false) {
    const id = activeId.value!;
    return perform(() => getDesktopApi().agentHost.request('switchBranch', { id, leafId, discardPending }));
  }

  /** 删除失败的会话仍可重试。已删除的会话即使没能进回收站，也不再出现在历史中。 */
  function deleteSessions(sessionIds: string[]) {
    return perform(async () => {
      const client = getDesktopApi().agentHost;
      const result = await client.request('deleteSessions', { sessionIds });
      deleteFailures.value = result.failures;
      if (result.cleanupFailures) sessionCleanup.value.push(...result.cleanupFailures);
      history.value = await client.request('history', undefined);
      catalog.value = await requestCreation('readSessionState', {});
    });
  }

  function loadSessionCleanup() {
    return perform(async () => {
      const paths = await getDesktopApi().agentHost.request('listSessionCleanup', undefined);
      sessionCleanup.value = paths.map(path => ({ path, message: '' }));
    });
  }

  async function retrySessionCleanup() {
    cleaningSessions.value = true;
    await perform(async () => {
      const result = await getDesktopApi().agentHost.request('retrySessionCleanup', undefined);
      sessionCleanup.value = result.cleanupFailures ?? [];
    });
    cleaningSessions.value = false;
  }

  async function loadHistory() {
    return perform(async () => {
      history.value = await getDesktopApi().agentHost.request('history', undefined);
    });
  }

  async function open(item: HistoryItem) {
    const workId = owner(item.id);
    const choice = choose(workId);
    const version = ++viewVersion;
    return perform(async () => {
      const id = await getDesktopApi().agentHost.request('open', { file: item.file });
      if (choices.get(workId) === choice) await remember(workId, item.id);
      if (version === viewVersion) {
        scope.value = workId;
        activeId.value = id;
      }
    });
  }

  /** 宿主移动历史文件；已打开的会话关闭后以新句柄重新打开。 */
  async function assign(sessionId: string) {
    const workId = creation.workId!;
    const version = viewVersion;
    return perform(async () => {
      const client = getDesktopApi().agentHost;
      const reopened = await client.request('assignSession', { sessionId, workId });
      const [next, items] = await Promise.all([
        requestCreation('readSessionState', {}),
        client.request('history', undefined)
      ]);
      catalog.value = next;
      history.value = items;
      if (version !== viewVersion) return;
      if (reopened) await select(reopened);
      else await changeScope(workId);
    });
  }

  async function rename(id: string, name: string) {
    return perform(() => getDesktopApi().agentHost.request('rename', { id, name }));
  }

  async function setSessionImageGeneration(enabled: boolean | null, id = activeId.value) {
    if (!id) return false;
    return perform(() => getDesktopApi().agentHost.request('setSessionImageGeneration', { id, enabled }));
  }

  /** 按会话 ID 打开或切到对应会话（已打开则直接选中，否则从历史重新加载）。 */
  async function openSessionById(sessionId: string): Promise<boolean> {
    if (!connected.value) await connect();
    if (!connected.value) return false;
    const live = state.value?.sessions.find(item => item.sessionId === sessionId);
    if (live) return select(live.id);
    let item = history.value.find(entry => entry.id === sessionId);
    if (!item) {
      await loadHistory();
      item = history.value.find(entry => entry.id === sessionId);
    }
    if (!item) return false;
    return open(item);
  }

  async function view(entry: SessionEntry) {
    return entry.live ? select(entry.live.id) : open(entry.item!);
  }

  watch(
    () => creation.workId,
    workId => {
      void changeScope(workId);
    }
  );
  // 永久删除作品会清除查看位置并移走其会话历史，重新读取两者。
  const offLibrary = creation.onEvent(event => {
    if (event.change.kind !== 'library') return;
    void Promise.all([
      requestCreation('readSessionState', {}),
      getDesktopApi().agentHost.request('history', undefined)
    ]).then(
      ([next, items]) => {
        catalog.value = next;
        history.value = items;
      },
      cause => {
        error.value = toErrorMessage(cause);
      }
    );
  });

  onScopeDispose(() => {
    offLibrary();
    offEvents?.();
    offDisconnected?.();
    attachments.dispose();
    for (const list of failures.values()) for (const item of list) revokeDraftAttachments(item.draft.attachments);
    for (const list of Object.values(outgoing.value)) releaseOutgoingPreviews(list);
    outgoing.value = {};
  });
  return {
    state,
    setEditorContextSource,
    setEntryOpener,
    canOpenReference,
    openReference,
    catalog,
    scope,
    creating,
    preparing,
    failedDrafts,
    retryDraft: (failed: FailedDraft) => sendDraft(failed),
    editFailedDraft: (failed: FailedDraft) => restoreDraft(draftKey.value, takeFailedDraft(failed)),
    removeFailedDraft: (failed: FailedDraft) => revokeDraftAttachments(takeFailedDraft(failed).attachments),
    canRestoreDraft: computed(() => !hasDraft(draftKey.value)),
    entries,
    recent,
    rename,
    setSessionImageGeneration,
    openSessionById,
    view,
    owner,
    changeScope,
    assign,
    connected,
    connecting,
    error,
    dismissError,
    activeId,
    active,
    draft,
    quotedSelection: quotes.current,
    draftReferences: references.current,
    addReference: references.add,
    removeReference: references.remove,
    clearReferences: references.clear,
    draftAttachments: attachments.current,
    addDraftAttachments: attachments.add,
    removeDraftAttachment: attachments.remove,
    clearDraftAttachments: attachments.clear,
    pickAttachments,
    addBrowserFiles,
    currentModelChoice,
    supportsImages,
    hasImageAttachments,
    imageAttachmentBlocked,
    composerFocusVersion: quotes.focusVersion,
    quoteToChat,
    clearQuote: quotes.clear,
    selectedModel,
    history,
    composeInstructions,
    selectInstructions,
    composeMode,
    connect,
    perform,
    select,
    newDraft,
    create,
    send,
    editMessage,
    switchBranch,
    extractChapter,
    currentReviewId,
    prepareReview,
    deleteSessions,
    deleteFailures,
    sessionCleanup,
    cleaningSessions,
    loadSessionCleanup,
    retrySessionCleanup,
    activeOutgoing,
    retryOutgoing,
    discardOutgoing,
    recallQueued,
    loadHistory,
    open,
    title: sessionTitle
  };
});

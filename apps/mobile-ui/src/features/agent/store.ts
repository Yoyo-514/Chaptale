import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';

import type {
  Approval,
  ApprovalScope,
  EditMode,
  HistoryItem,
  HostEvent,
  HostState,
  ModelChoice,
  ModelRef
} from '@chaptale/agent-host/protocol';
import type { CleanupFailure, ReviewItem } from '@chaptale/creation/contracts';

import { useWorksStore } from '@/features/works';
import { getHost, usePrefsStore } from '@/platform';

import { applyHostEvent } from './host-events.ts';

const MODE_ORDER: EditMode[] = ['review', 'discuss', 'direct'];

export function modelKey(refItem: ModelRef): string {
  return `${refItem.provider}/${refItem.id}`;
}

function emptyHostState(): HostState {
  return {
    cursor: 0,
    settings: {
      defaultInstructions: [],
      editorInstructions: [],
      lastEditorModel: null,
      namedInstructions: [],
      defaultMode: 'review',
      lastModel: null,
      toolPermissions: []
    },
    models: [],
    sessions: [],
    approvals: [],
    tools: []
  };
}

export const useAgentStore = defineStore('mobile-agent', () => {
  const prefs = usePrefsStore();
  const worksStore = useWorksStore();

  const snapshot = ref<HostState>(emptyHostState());
  const history = ref<HistoryItem[]>([]);
  const sessionCleanup = ref<CleanupFailure[]>([]);
  const cleaningSessions = ref(false);
  const historyError = ref('');
  const activeId = ref<string | null>(null);
  const chatWorkId = ref<string | null>(null);
  const selectedModelKey = ref('');
  const selectedMode = ref<EditMode>('review');
  const reviewItems = ref<ReviewItem[]>([]);
  const decidingReview = ref(false);
  const notice = ref('');

  let unsubscribeAgent: (() => void) | null = null;
  let unsubscribeCreation: (() => void) | null = null;
  let stopWorkWatch: (() => void) | null = null;
  let bufferedEvents: HostEvent[] | null = null;
  let reviewSeq = 0;

  const models = computed(() => snapshot.value.models);
  const activeSession = computed(() => snapshot.value.sessions.find(item => item.id === activeId.value) ?? null);
  const isReadonly = computed(() => Boolean(activeSession.value?.readonly));
  const anyRunning = computed(() => snapshot.value.sessions.some(item => item.running));
  const pendingReviewCount = computed(() => reviewItems.value.length);

  const selectedModel = computed<ModelChoice | null>(
    () => models.value.find(item => modelKey(item) === selectedModelKey.value) ?? null
  );

  const activeApproval = computed<Approval | null>(() => {
    const list = snapshot.value.approvals;
    if (list.length === 0) return null;
    if (activeId.value) {
      const matched = list.find(item => item.sessionId === activeId.value);
      if (matched) return matched;
    }
    return list[0];
  });

  const filteredHistory = computed(() => history.value.filter(item => item.workId === chatWorkId.value));

  const chatWorkTitle = computed(() => {
    if (chatWorkId.value === null) return '独立会话';
    return worksStore.works.find(item => item.id === chatWorkId.value)?.title ?? '未关联作品';
  });

  function syncSelectedModel(preferred?: ModelRef | null) {
    const list = snapshot.value.models;
    if (list.length === 0) {
      selectedModelKey.value = '';
      return;
    }
    const candidates = [preferred, selectedModel.value, snapshot.value.settings.lastModel, list[0]];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const key = modelKey(candidate);
      if (list.some(item => modelKey(item) === key)) {
        selectedModelKey.value = key;
        return;
      }
    }
  }

  async function refreshHistory(): Promise<void> {
    try {
      history.value = await getHost().agent.request('history', undefined);
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function refreshPendingReviews(): Promise<void> {
    const seq = ++reviewSeq;
    const sessionId = activeSession.value?.sessionId;
    if (!sessionId) {
      reviewItems.value = [];
      return;
    }
    try {
      const res = await getHost().creation.request('listReviewItems', { sessionId });
      if (seq !== reviewSeq) return;
      reviewItems.value = res.ok ? res.value : [];
    } catch {
      if (seq === reviewSeq) reviewItems.value = [];
    }
  }

  function handleHostEvent(event: HostEvent) {
    if (bufferedEvents) {
      bufferedEvents.push(event);
      return;
    }
    const wasRunning = activeSession.value?.running ?? false;
    applyHostEvent(snapshot.value, event);

    if (event.kind === 'models') {
      syncSelectedModel(activeSession.value?.model);
    } else if (event.kind === 'settings') {
      if (!activeSession.value) selectedMode.value = event.settings.defaultMode;
    } else if (event.kind === 'closed' && activeId.value === event.id) {
      activeId.value = null;
      reviewItems.value = [];
    } else if (event.kind === 'running' && event.id === activeId.value && wasRunning && !event.running) {
      void refreshPendingReviews();
      void refreshHistory();
    }
  }

  async function init(): Promise<void> {
    chatWorkId.value = worksStore.activeWorkId;

    if (!unsubscribeAgent) {
      bufferedEvents = [];
      unsubscribeAgent = getHost().agent.subscribe(handleHostEvent);
    }

    if (!unsubscribeCreation) {
      unsubscribeCreation = getHost().creation.subscribe(event => {
        if (event.change.kind === 'review' || event.change.kind === 'reviewBatch') {
          void refreshPendingReviews();
        } else if (event.change.kind === 'library') {
          void refreshHistory();
        }
      });
    }

    if (!stopWorkWatch) {
      stopWorkWatch = watch(
        () => worksStore.activeWorkId,
        workId => {
          if (chatWorkId.value === workId) return;
          chatWorkId.value = workId;
          if (activeSession.value && activeSession.value.workId !== workId) {
            activeId.value = null;
            reviewItems.value = [];
          }
          void refreshHistory();
        }
      );
    }

    const state = await getHost().agent.request('state', undefined);
    snapshot.value = state;
    const queued = bufferedEvents ?? [];
    bufferedEvents = null;
    for (const event of queued) handleHostEvent(event);

    selectedMode.value = snapshot.value.settings.defaultMode;
    syncSelectedModel(snapshot.value.settings.lastModel);

    const existing = snapshot.value.sessions.find(item => item.workId === chatWorkId.value);
    if (existing) {
      activeId.value = existing.id;
      if (existing.model) syncSelectedModel(existing.model);
      if (existing.mode) selectedMode.value = existing.mode;
    }

    await Promise.all([refreshHistory(), refreshPendingReviews()]);
  }

  function dispose(): void {
    unsubscribeAgent?.();
    unsubscribeAgent = null;
    unsubscribeCreation?.();
    unsubscribeCreation = null;
    stopWorkWatch?.();
    stopWorkWatch = null;
    bufferedEvents = null;
  }

  function selectChatWork(workId: string | null) {
    chatWorkId.value = workId;
    if (workId !== null) worksStore.selectWork(workId);
    if (activeSession.value && activeSession.value.workId !== workId) {
      activeId.value = null;
      reviewItems.value = [];
    }
    notice.value = '';
    void refreshHistory();
  }

  function startNewSession() {
    activeId.value = null;
    reviewItems.value = [];
    notice.value = '';
    selectedMode.value = snapshot.value.settings.defaultMode;
  }

  async function openHistory(item: HistoryItem): Promise<void> {
    notice.value = '';
    try {
      const existing = snapshot.value.sessions.find(session => session.file === item.file);
      const id = existing ? existing.id : await getHost().agent.request('open', { file: item.file });
      activeId.value = id;
      const opened = snapshot.value.sessions.find(session => session.id === id);
      if (opened) {
        chatWorkId.value = opened.workId;
        if (opened.model) syncSelectedModel(opened.model);
        if (opened.mode) selectedMode.value = opened.mode;
      }
      await refreshPendingReviews();
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function loadSessionCleanup() {
    historyError.value = '';
    try {
      const paths = await getHost().agent.request('listSessionCleanup', undefined);
      sessionCleanup.value = paths.map(path => ({ path, message: '' }));
    } catch (error) {
      historyError.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function retrySessionCleanup() {
    historyError.value = '';
    cleaningSessions.value = true;
    try {
      const result = await getHost().agent.request('retrySessionCleanup', undefined);
      sessionCleanup.value = result.cleanupFailures ?? [];
    } catch (error) {
      historyError.value = error instanceof Error ? error.message : String(error);
    } finally {
      cleaningSessions.value = false;
    }
  }

  async function deleteHistory(item: HistoryItem): Promise<boolean> {
    historyError.value = '';
    try {
      const result = await getHost().agent.request('deleteSessions', { sessionIds: [item.id] });
      const failure = result.failures[0];
      if (failure) {
        historyError.value = `未删除“${item.title}”：${failure.message}`;
        return false;
      }
      if (result.cleanupFailures) sessionCleanup.value.push(...result.cleanupFailures);
      if (activeSession.value?.file === item.file || activeSession.value?.sessionId === item.id) {
        activeId.value = null;
        reviewItems.value = [];
      }
      prefs.log(`已删除会话：${item.title}`);
      await refreshHistory();
      return true;
    } catch (error) {
      historyError.value = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  async function chooseModel(model: ModelChoice): Promise<void> {
    selectedModelKey.value = modelKey(model);
    if (!activeSession.value || activeSession.value.readonly) return;
    try {
      await getHost().agent.request('model', {
        id: activeSession.value.id,
        model: { provider: model.provider, id: model.id }
      });
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function cycleMode(): Promise<void> {
    if (isReadonly.value) return;
    const next = MODE_ORDER[(MODE_ORDER.indexOf(selectedMode.value) + 1) % MODE_ORDER.length];
    selectedMode.value = next;
    if (!activeSession.value) return;
    try {
      await getHost().agent.request('mode', { id: activeSession.value.id, mode: next });
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function send(rawText: string): Promise<boolean> {
    const text = rawText.trim();
    if (!text) return false;
    if (isReadonly.value) {
      notice.value = '只读历史会话不能继续发送消息';
      return false;
    }
    const model = selectedModel.value;
    if (!model) {
      notice.value = '请先在设置中配置模型供应商';
      return false;
    }

    notice.value = '';
    try {
      let id = activeSession.value?.id;
      if (!id) {
        id = await getHost().agent.request('create', {
          model: { provider: model.provider, id: model.id },
          workId: chatWorkId.value
        });
        activeId.value = id;
        if (selectedMode.value !== snapshot.value.settings.defaultMode) {
          await getHost().agent.request('mode', { id, mode: selectedMode.value });
        }
      }

      const running = snapshot.value.sessions.find(item => item.id === id)?.running ?? false;
      await getHost().agent.request('prompt', {
        id,
        text,
        ...(running ? { delivery: 'followUp' as const } : {})
      });
      void refreshHistory();
      return true;
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  async function stop(): Promise<void> {
    const session = activeSession.value;
    if (!session?.running) return;
    try {
      await getHost().agent.request('cancel', { id: session.id });
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  async function dismissSessionError(): Promise<void> {
    const session = activeSession.value;
    if (!session?.error) return;
    try {
      await getHost().agent.request('dismissError', { id: session.id });
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
    }
  }

  const approvalError = ref<{ id: string; message: string }>();
  async function approve(allow: boolean, scope?: ApprovalScope): Promise<void> {
    const approval = activeApproval.value;
    if (!approval) return;
    approvalError.value = undefined;
    try {
      await getHost().agent.request('approve', {
        id: approval.id,
        allow,
        ...(allow && scope ? { scope } : {})
      });
    } catch (error) {
      approvalError.value = { id: approval.id, message: error instanceof Error ? error.message : String(error) };
    }
  }

  async function decideAllPending(decision: 'accept' | 'reject'): Promise<boolean> {
    const sessionId = activeSession.value?.sessionId;
    if (!sessionId || reviewItems.value.length === 0 || decidingReview.value) return false;

    decidingReview.value = true;
    notice.value = '';
    try {
      const byWork = new Map<string, ReviewItem[]>();
      for (const item of reviewItems.value) {
        const list = byWork.get(item.workId);
        if (list) list.push(item);
        else byWork.set(item.workId, [item]);
      }

      for (const [workId, items] of byWork) {
        const res = await getHost().creation.request('decidePending', {
          commandId: crypto.randomUUID(),
          sessionId,
          workId,
          decision,
          targets: items.map(item => ({
            changeId: item.target.changeId,
            expectedVersion: item.target.expectedVersion,
            expectedRevisionId: item.target.expectedRevisionId,
            expectedLocation: item.target.expectedLocation
              ? { parentId: item.target.expectedLocation.parentId, position: item.target.expectedLocation.position }
              : null
          }))
        });
        if (!res.ok) {
          notice.value = res.error.message;
          await refreshPendingReviews();
          return false;
        }
      }

      prefs.log(`${decision === 'accept' ? '已接受' : '已拒绝'}全部待审修改`);
      await refreshPendingReviews();
      return true;
    } catch (error) {
      notice.value = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      decidingReview.value = false;
    }
  }

  return {
    snapshot,
    history,
    activeId,
    chatWorkId,
    chatWorkTitle,
    selectedModelKey,
    selectedModel,
    selectedMode,
    models,
    activeSession,
    activeApproval,
    approvalError,
    filteredHistory,
    reviewItems,
    decidingReview,
    pendingReviewCount,
    anyRunning,
    isReadonly,
    notice,
    init,
    dispose,
    refreshHistory,
    refreshPendingReviews,
    selectChatWork,
    startNewSession,
    openHistory,
    deleteHistory,
    historyError,
    sessionCleanup,
    cleaningSessions,
    loadSessionCleanup,
    retrySessionCleanup,
    chooseModel,
    cycleMode,
    send,
    stop,
    dismissSessionError,
    approve,
    decideAllPending
  };
});

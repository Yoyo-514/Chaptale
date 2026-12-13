import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';

import type {
  Document,
  Entry,
  RecoveryDraft,
  ResourceAttributes,
  SaveDocumentInput
} from '@chaptale/creation/contracts';
import { countDocumentWords } from '@chaptale/creation/text';

import { useWorksStore } from '@/features/works';
import { getHost, usePrefsStore } from '@/platform';

const DRAFT_DEBOUNCE_MS = 800;

export const useWriterStore = defineStore('mobile-writer', () => {
  const prefs = usePrefsStore();
  const worksStore = useWorksStore();

  const entries = ref<Entry[]>([]);
  const section = ref<Entry['section']>('manuscript');
  const activeDocument = ref<Document | null>(null);
  const title = ref('');
  const content = ref('');
  const savedTitle = ref('');
  const savedContent = ref('');
  const saving = ref(false);
  const loading = ref(false);
  const notice = ref('');
  const recoveryDraft = ref<RecoveryDraft | null>(null);
  const draftVersion = ref<string | null>(null);
  const conflictDocument = ref<Document | null>(null);

  let entriesSeq = 0;
  let openSeq = 0;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let writeQueue: Promise<unknown> = Promise.resolve();
  let unsubscribeCreation: (() => void) | null = null;
  let stopWorkWatch: (() => void) | null = null;
  let lifecycleBound = false;

  const activeWorkId = computed(() => worksStore.activeWorkId);
  const dirty = computed(
    () => activeDocument.value !== null && (content.value !== savedContent.value || title.value !== savedTitle.value)
  );
  const wordCount = computed(() => countDocumentWords(content.value));

  // 写作页常驻。对话页新建作品也会切换当前作品，共用写作页的未保存确认。
  type SwitchAction = { action: '切换' | '新建'; run: () => void | Promise<unknown> };
  const pendingSwitch = shallowRef<SwitchAction | null>(null);

  function requestSwitch(run: SwitchAction['run'], action: SwitchAction['action'] = '切换') {
    if (!dirty.value) return run();
    pendingSwitch.value = { action, run };
  }

  async function resolveSwitch(choice: 'save' | 'discard' | 'cancel') {
    const pending = pendingSwitch.value!;
    pendingSwitch.value = null;
    if (choice === 'cancel') return;
    if (choice === 'save' && !(await save())) return;
    if (choice === 'discard') await discardUnsavedChanges();
    return pending.run();
  }

  function clearDraftTimer() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
  }

  function enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = writeQueue.then(operation, operation);
    writeQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function resetEditor() {
    clearDraftTimer();
    openSeq++;
    activeDocument.value = null;
    title.value = '';
    content.value = '';
    savedTitle.value = '';
    savedContent.value = '';
    recoveryDraft.value = null;
    draftVersion.value = null;
    conflictDocument.value = null;
    notice.value = '';
  }

  function captureSnapshot(workId: string, doc: Document): Omit<SaveDocumentInput, 'commandId'> {
    return {
      workId,
      documentId: doc.id,
      expectedRevisionId: doc.revisionId,
      title: title.value,
      format: doc.format,
      content: content.value,
      ...(doc.attributes && { attributes: JSON.parse(JSON.stringify(doc.attributes)) as ResourceAttributes })
    };
  }

  async function writeDraftWithRetry(
    input: Omit<SaveDocumentInput, 'commandId'>,
    draftId: string
  ): Promise<string | null> {
    const first = await getHost().creation.request('writeDraft', {
      ...input,
      draftId,
      expectedDraftVersion: draftVersion.value
    });
    if (first.ok) {
      draftVersion.value = first.value.version;
      return first.value.version;
    }
    if (first.error.code === 'draft-conflict') {
      draftVersion.value = first.error.actualVersion;
      const retry = await getHost().creation.request('writeDraft', {
        ...input,
        draftId,
        expectedDraftVersion: draftVersion.value
      });
      if (retry.ok) {
        draftVersion.value = retry.value.version;
        return retry.value.version;
      }
      throw new Error(retry.error.message);
    }
    throw new Error(first.error.message);
  }

  function scheduleDraft() {
    clearDraftTimer();
    if (!activeDocument.value || recoveryDraft.value) return;
    draftTimer = setTimeout(() => {
      draftTimer = null;
      void persistDraftNow();
    }, DRAFT_DEBOUNCE_MS);
  }

  function persistDraftNow(): Promise<boolean> {
    clearDraftTimer();
    return enqueueWrite(async () => {
      const workId = activeWorkId.value;
      const doc = activeDocument.value;
      if (!workId || !doc || recoveryDraft.value || saving.value) return true;

      try {
        if (dirty.value) {
          const snapshot = captureSnapshot(workId, doc);
          await writeDraftWithRetry(snapshot, crypto.randomUUID());
        } else if (draftVersion.value) {
          const res = await getHost().creation.request('discardDraft', {
            workId,
            documentId: doc.id,
            draftId: draftVersion.value
          });
          if (res.ok) draftVersion.value = res.value.version;
        }
        return true;
      } catch (error) {
        notice.value = `草稿保存失败：${error instanceof Error ? error.message : String(error)}`;
        return false;
      }
    });
  }

  function updateContent(next: string) {
    content.value = next;
    scheduleDraft();
  }

  function updateTitle(next: string) {
    title.value = next;
    scheduleDraft();
  }

  async function openEntry(entry: Entry): Promise<void> {
    if (entry.kind !== 'document') return;
    const workId = activeWorkId.value;
    if (!workId) return;

    clearDraftTimer();
    const seq = ++openSeq;
    loading.value = true;
    notice.value = '';
    conflictDocument.value = null;

    try {
      const [docRes, draftRes] = await Promise.all([
        getHost().creation.request('readDocument', { workId, documentId: entry.id }),
        getHost().creation.request('readDraftState', { workId, documentId: entry.id })
      ]);
      if (seq !== openSeq) return;
      if (!docRes.ok) {
        notice.value = docRes.error.message;
        return;
      }

      const doc = docRes.value;
      section.value = doc.section;
      activeDocument.value = doc;
      title.value = doc.title;
      content.value = doc.content;
      savedTitle.value = doc.title;
      savedContent.value = doc.content;

      if (draftRes.ok) {
        draftVersion.value = draftRes.value.version;
        const draft = draftRes.value.draft;
        recoveryDraft.value = draft && (draft.content !== doc.content || draft.title !== doc.title) ? draft : null;
      } else {
        draftVersion.value = null;
        recoveryDraft.value = null;
      }

      prefs.rememberEntry(doc.id);
    } catch (error) {
      if (seq === openSeq) {
        notice.value = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (seq === openSeq) loading.value = false;
    }
  }

  function restoreRecoveryDraft() {
    const draft = recoveryDraft.value;
    const doc = activeDocument.value;
    if (!draft || !doc) return;
    activeDocument.value = {
      ...doc,
      format: draft.format,
      revisionId: draft.expectedRevisionId,
      attributes: draft.attributes ?? doc.attributes
    };
    title.value = draft.title;
    content.value = draft.content;
    recoveryDraft.value = null;
    notice.value = '';
    scheduleDraft();
  }

  async function discardRecoveryDraft(): Promise<void> {
    const workId = activeWorkId.value;
    const doc = activeDocument.value;
    if (!workId || !doc) return;
    await enqueueWrite(async () => {
      if (draftVersion.value) {
        const res = await getHost().creation.request('discardDraft', {
          workId,
          documentId: doc.id,
          draftId: draftVersion.value
        });
        if (!res.ok) {
          notice.value = res.error.message;
          return;
        }
        draftVersion.value = res.value.version;
      }
      recoveryDraft.value = null;
      notice.value = '';
    });
  }

  async function save(): Promise<boolean> {
    const workId = activeWorkId.value;
    const doc = activeDocument.value;
    if (!workId || !doc) return true;
    if (!dirty.value) return true;
    if (recoveryDraft.value) {
      notice.value = '请先恢复或放弃上次未保存的草稿';
      return false;
    }

    clearDraftTimer();
    // 在入队前立即冻结快照，后续输入不得污染本次保存回执基线。
    const snapshot: SaveDocumentInput = {
      ...captureSnapshot(workId, doc),
      commandId: crypto.randomUUID()
    };

    return enqueueWrite(async () => {
      if (activeWorkId.value !== workId || activeDocument.value?.id !== doc.id) return false;
      saving.value = true;
      notice.value = '';

      try {
        const { commandId, ...draftInput } = snapshot;
        await writeDraftWithRetry(draftInput, commandId);

        const res = await getHost().creation.request('saveDocument', snapshot);
        if (!res.ok) {
          if (res.error.code === 'revision-conflict') {
            notice.value = '正文已被其他修改更新，请选择保留本地或载入最新内容';
            const latest = await getHost().creation.request('readDocument', {
              workId,
              documentId: doc.id
            });
            if (latest.ok && activeDocument.value?.id === doc.id) {
              conflictDocument.value = latest.value;
            }
          } else {
            notice.value = res.error.message;
          }
          return false;
        }

        if (activeDocument.value?.id === doc.id) {
          savedTitle.value = snapshot.title;
          savedContent.value = snapshot.content;
          activeDocument.value = {
            ...res.value,
            kind: 'document',
            format: snapshot.format,
            content: snapshot.content,
            attributes: snapshot.attributes ?? activeDocument.value.attributes
          };
          draftVersion.value = null;
          conflictDocument.value = null;
          entries.value = entries.value.map(item => (item.id === res.value.id ? res.value : item));
        }

        prefs.log(`已保存：${res.value.title}`);
        if (dirty.value) scheduleDraft();
        return !dirty.value;
      } catch (error) {
        notice.value = error instanceof Error ? error.message : String(error);
        return false;
      } finally {
        saving.value = false;
      }
    });
  }

  async function resolveConflictKeepLocal(): Promise<boolean> {
    const latest = conflictDocument.value;
    if (!latest || !activeDocument.value) return false;
    activeDocument.value = { ...activeDocument.value, revisionId: latest.revisionId };
    conflictDocument.value = null;
    notice.value = '';
    return save();
  }

  async function resolveConflictAcceptLatest(): Promise<void> {
    const latest = conflictDocument.value;
    if (!latest) return;
    await discardRecoveryDraft();
    activeDocument.value = latest;
    title.value = latest.title;
    content.value = latest.content;
    savedTitle.value = latest.title;
    savedContent.value = latest.content;
    conflictDocument.value = null;
    notice.value = '';
  }

  async function discardUnsavedChanges(): Promise<void> {
    clearDraftTimer();
    const doc = activeDocument.value;
    if (!doc) return;
    await discardRecoveryDraft();
    title.value = savedTitle.value;
    content.value = savedContent.value;
    conflictDocument.value = null;
    notice.value = '';
  }

  async function refreshEntries(workId: string | null, autoOpen: boolean): Promise<void> {
    const seq = ++entriesSeq;
    if (!workId) {
      entries.value = [];
      resetEditor();
      return;
    }

    try {
      const res = await getHost().creation.request('listEntries', { workId });
      if (seq !== entriesSeq || activeWorkId.value !== workId) return;
      if (!res.ok) {
        notice.value = res.error.message;
        return;
      }
      entries.value = res.value;

      const currentDoc = activeDocument.value;
      if (currentDoc) {
        const matched = res.value.find(item => item.id === currentDoc.id && item.kind === 'document');
        if (!matched) {
          resetEditor();
        } else if (!autoOpen && !dirty.value && !recoveryDraft.value && matched.revisionId !== currentDoc.revisionId) {
          await openEntry(matched);
          return;
        }
      }

      if (!autoOpen || activeDocument.value) return;

      const preferred = prefs.lastEntryId
        ? res.value.find(item => item.id === prefs.lastEntryId && item.kind === 'document')
        : undefined;
      const firstManuscript = res.value.find(item => item.section === 'manuscript' && item.kind === 'document');
      const firstDocument = res.value.find(item => item.kind === 'document');
      const target = preferred ?? firstManuscript ?? firstDocument;
      if (target) {
        await openEntry(target);
      } else {
        resetEditor();
      }
    } catch (error) {
      if (seq === entriesSeq) {
        notice.value = error instanceof Error ? error.message : String(error);
      }
    }
  }

  async function createDocument(
    docTitle: string,
    targetSection: Entry['section'] = section.value
  ): Promise<Entry | null> {
    const workId = activeWorkId.value;
    const trimmed = docTitle.trim();
    if (!workId || !trimmed) return null;

    const res = await getHost().creation.request('createEntry', {
      commandId: crypto.randomUUID(),
      workId,
      parentId: null,
      section: targetSection,
      kind: 'document',
      title: trimmed,
      format: 'markdown',
      content: ''
    });
    if (!res.ok) {
      notice.value = res.error.message;
      return null;
    }
    section.value = targetSection;
    prefs.log(`新建${targetSection === 'manuscript' ? '章节' : '资料'}：${res.value.title}`);
    await refreshEntries(workId, false);
    await openEntry(res.value);
    return res.value;
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden' && dirty.value) {
      void persistDraftNow();
    }
  }

  function handlePageHide() {
    if (dirty.value) {
      void persistDraftNow();
    }
  }

  async function reloadActiveWork(): Promise<void> {
    resetEditor();
    await refreshEntries(activeWorkId.value, true);
  }

  async function init(): Promise<void> {
    if (!unsubscribeCreation) {
      unsubscribeCreation = getHost().creation.subscribe(event => {
        const workId = activeWorkId.value;
        if (!workId) return;
        if (event.change.kind === 'library') {
          if (event.change.work.id === workId) {
            void reloadActiveWork();
          }
          return;
        }
        if (event.cursor.workId !== workId) return;
        const kind = event.change.kind;
        if (kind === 'entry' || kind === 'entries' || kind === 'move' || kind === 'textReplacement') {
          void refreshEntries(workId, false);
        }
      });
    }

    if (!stopWorkWatch) {
      stopWorkWatch = watch(
        () => worksStore.activeWorkId,
        workId => {
          resetEditor();
          void refreshEntries(workId, true);
        }
      );
    }

    if (!lifecycleBound) {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      window.addEventListener('pagehide', handlePageHide);
      lifecycleBound = true;
    }

    await refreshEntries(worksStore.activeWorkId, true);
  }

  function dispose(): void {
    clearDraftTimer();
    unsubscribeCreation?.();
    unsubscribeCreation = null;
    stopWorkWatch?.();
    stopWorkWatch = null;
    if (lifecycleBound) {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      lifecycleBound = false;
    }
  }

  function settled(): Promise<unknown> {
    return writeQueue;
  }

  return {
    entries,
    section,
    activeDocument,
    title,
    content,
    savedTitle,
    savedContent,
    saving,
    loading,
    notice,
    recoveryDraft,
    draftVersion,
    conflictDocument,
    dirty,
    wordCount,
    pendingSwitch,
    requestSwitch,
    resolveSwitch,
    init,
    dispose,
    refreshEntries,
    reloadActiveWork,
    openEntry,
    updateContent,
    updateTitle,
    persistDraftNow,
    restoreRecoveryDraft,
    discardRecoveryDraft,
    save,
    resolveConflictKeepLocal,
    resolveConflictAcceptLatest,
    discardUnsavedChanges,
    createDocument,
    settled
  };
});

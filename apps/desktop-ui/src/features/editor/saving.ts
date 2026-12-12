import type { EditorState } from '@codemirror/state';
import { computed, onScopeDispose, watch, type Ref } from 'vue';

import type { Document, Entry, ResourceAttributes, SaveDocumentInput } from '@chaptale/creation/contracts';
import { countDocumentStats } from '@chaptale/creation/text';

import { CreationRequestError, requestCreation, useCreationStore } from '@/features/creation';
import { useNotificationStore } from '@/features/notifications';
import { toErrorMessage } from '@/utils/desktop-api';

import { DocumentBuffer } from './codemirror/document-buffer';
import type { OpenDocuments } from './documents';
import { writingTiming } from './timing';
import type { EditorTab } from './types';

function isDirty(tab: EditorTab, buffer: DocumentBuffer) {
  return (
    buffer.dirty ||
    tab.title !== tab.document!.title ||
    tab.format !== tab.document!.format ||
    JSON.stringify(tab.attributes) !== JSON.stringify(tab.document!.attributes)
  );
}

function snapshot(tab: EditorTab, buffer: DocumentBuffer): Omit<SaveDocumentInput, 'commandId'> {
  return {
    workId: tab.workId,
    documentId: tab.id,
    expectedRevisionId: tab.document!.revisionId,
    title: tab.title,
    format: tab.format,
    content: buffer.content,
    // 属性在入队时捕获为独立的 JSON 快照，后续编辑不影响在途请求。
    ...(tab.attributes && { attributes: JSON.parse(JSON.stringify(tab.attributes)) as ResourceAttributes })
  };
}

/** 保存与恢复草稿：每份文稿的写入按顺序排队，保存结束后保留请求期间的后续输入。 */
export function useDocumentSaving(documents: OpenDocuments, autoSave: Readonly<Ref<boolean>>) {
  const creation = useCreationStore();
  const notifications = useNotificationStore();
  const { tabs, buffers, find, patch, bumpBufferVersion } = documents;
  const hasUnsaved = computed(() => tabs.value.some(tab => tab.dirty || tab.saving));
  const queues = new Map<string, Promise<unknown>>();
  type SaveSnapshot = { input: SaveDocumentInput; state: EditorState };
  const saves = new Map<string, { done: Promise<boolean>; next?: SaveSnapshot }>();
  const attempts = new Map<string, SaveSnapshot>();
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingAutoSaves = new Set<string>();

  function clearRecoveryTimer(id: string) {
    const timer = recoveryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      recoveryTimers.delete(id);
    }
  }
  function clearSaveTimer(id: string) {
    const timer = saveTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      saveTimers.delete(id);
    }
  }
  function clearAllSaveTimers() {
    for (const timer of saveTimers.values()) clearTimeout(timer);
    saveTimers.clear();
    pendingAutoSaves.clear();
  }
  function clearTimers(id: string) {
    clearRecoveryTimer(id);
    clearSaveTimer(id);
    pendingAutoSaves.delete(id);
  }
  function clearAllTimers() {
    for (const timer of recoveryTimers.values()) clearTimeout(timer);
    recoveryTimers.clear();
    clearAllSaveTimers();
  }
  watch(
    autoSave,
    enabled => {
      if (!enabled) clearAllSaveTimers();
    },
    { flush: 'sync' }
  );
  /** 标签回到给定的正式稿：丢弃本地输入与未完成的保存尝试，编辑器按新代次重建。 */
  function resetToDocument(id: string, document: Document) {
    const tab = find(id)!;
    attempts.delete(id);
    pendingAutoSaves.delete(id);
    buffers.set(id, new DocumentBuffer(document.content));
    patch(id, {
      document,
      title: document.title,
      format: document.format,
      attributes: document.attributes,
      dirty: false,
      conflict: null,
      saveError: '',
      stats: countDocumentStats(document.content, document.format),
      generation: tab.generation + 1
    });
  }
  function queue<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    queues.set(id, next);
    void next.then(
      () => {
        if (queues.get(id) === next) queues.delete(id);
      },
      () => {
        if (queues.get(id) === next) queues.delete(id);
      }
    );
    return next;
  }
  function updateBuffer(id: string, buffer: DocumentBuffer) {
    const tab = find(id);
    if (!tab?.document) return;
    buffers.set(id, buffer);
    patch(id, { dirty: isDirty(tab, buffer), stats: countDocumentStats(buffer.content, tab.format) });
    bumpBufferVersion(id);
    schedule(id);
  }
  function updateMetadata(
    id: string,
    fields: { title?: string; format?: Document['format']; attributes?: ResourceAttributes }
  ) {
    patch(id, fields);
    const buffer = buffers.get(id);
    if (buffer) updateBuffer(id, buffer);
  }
  function schedule(id: string) {
    clearRecoveryTimer(id);
    recoveryTimers.set(
      id,
      setTimeout(() => {
        recoveryTimers.delete(id);
        void persistRecovery(id);
      }, writingTiming.recoveryDelayMs)
    );
    clearSaveTimer(id);
    pendingAutoSaves.delete(id);
    const tab = find(id)!;
    if (autoSave.value && tab.dirty && !tab.saveError && !tab.conflict)
      saveTimers.set(
        id,
        setTimeout(() => {
          saveTimers.delete(id);
          if (!autoSave.value) return;
          if (saves.has(id)) {
            pendingAutoSaves.add(id);
            return;
          }
          void saveDocument(id);
        }, writingTiming.autoSaveDelayMs)
      );
  }

  async function writeRecovery(id: string, input: Omit<SaveDocumentInput, 'commandId'>, draftId: string) {
    const result = await requestCreation('writeDraft', {
      ...input,
      draftId,
      expectedDraftVersion: find(id)!.draftVersion
    });
    patch(id, { draftVersion: result.version, recoveryError: '' });
  }
  function persistRecovery(id: string): Promise<boolean> {
    clearRecoveryTimer(id);
    return queue(id, async () => {
      const buffer = buffers.get(id);
      if (!buffer) return true;
      try {
        if (attempts.has(id)) await reconcileSave(id, buffer);
        const tab = find(id)!;
        if (tab.recovery) return true;
        if (tab.dirty) await writeRecovery(id, snapshot(tab, buffer), crypto.randomUUID());
        else if (tab.draftVersion) await discardRecoveryNow(tab);
        return true;
      } catch (cause) {
        const action = find(id)!.dirty ? '保存' : '清理';
        patch(id, { recoveryError: `恢复草稿${action}失败：${toErrorMessage(cause)}` });
        return false;
      }
    });
  }
  async function discardRecoveryNow(tab: EditorTab) {
    if (tab.draftVersion) {
      const result = await requestCreation('discardDraft', {
        workId: tab.workId,
        documentId: tab.id,
        draftId: tab.draftVersion
      });
      patch(tab.id, { draftVersion: result.version, recovery: null, recoveryError: '' });
    }
  }
  async function discardRecovery(id: string) {
    try {
      await queue(id, () => discardRecoveryNow(find(id)!));
    } catch (cause) {
      patch(id, { recoveryError: toErrorMessage(cause) });
    }
  }
  function restoreRecovery(id: string) {
    const tab = find(id)!;
    const draft = tab.recovery!;
    const buffer = buffers.get(id)!;
    buffer.replaceContent(draft.content, true);
    patch(id, {
      title: draft.title,
      format: draft.format,
      attributes: draft.attributes ?? tab.attributes,
      recovery: null,
      document: { ...tab.document!, revisionId: draft.expectedRevisionId }
    });
    updateBuffer(id, buffer);
  }

  function acknowledge(buffer: DocumentBuffer, { input, state }: SaveSnapshot, saved: Entry) {
    const current = find(input.documentId)!;
    buffer.markSaved(state);
    const document: Document = {
      ...saved,
      kind: 'document',
      format: input.format,
      content: input.content,
      attributes: input.attributes ?? current.document!.attributes
    };
    patch(current.id, { document, dirty: isDirty({ ...current, document }, buffer), conflict: null, saveError: '' });
  }

  /** 只在上次提交结果未知时核对回执。草稿与下次手动保存都以实际提交的修订为基线。 */
  async function reconcileSave(id: string, buffer: DocumentBuffer) {
    const attempt = attempts.get(id)!;
    const saved = await requestCreation('readSaveReceipt', attempt.input);
    attempts.delete(id);
    if (saved) acknowledge(buffer, attempt, saved);
  }

  /** 发送引用只要求这次快照提交成功，关闭文稿还要确认之后没有新输入。 */
  function saveSnapshot(id: string): Promise<boolean> {
    const running = saves.get(id);
    const tab = find(id);
    const buffer = buffers.get(id);
    if (!tab?.document || !buffer || (!running && !tab.dirty && !attempts.has(id))) return Promise.resolve(true);
    if (tab.recovery) {
      patch(id, { saveError: '请先恢复或放弃上次未保存的草稿' });
      return Promise.resolve(false);
    }
    clearTimers(id);
    const captured = {
      input: { ...snapshot(tab, buffer), commandId: crypto.randomUUID() },
      state: buffer.prepareSave()
    };
    if (running) {
      running.next = captured;
      return running.done;
    }
    const done = queue(id, async () => {
      try {
        if (buffers.get(id) !== buffer) return false;
        patch(id, { saving: true, saveError: '' });
        if (attempts.has(id)) await reconcileSave(id, buffer);
        let attempt: SaveSnapshot | undefined = captured;
        while (attempt) {
          // 只更新前一次提交产生的修订身份，正文、属性与撤销边界沿用按键时的快照。
          attempt.input.expectedRevisionId = find(id)!.document!.revisionId;
          const { commandId, ...draftInput } = attempt.input;
          await writeRecovery(id, draftInput, commandId);
          attempts.set(id, attempt);
          const saved = await requestCreation('saveDocument', attempt.input);
          attempts.delete(id);
          acknowledge(buffer, attempt, saved);
          await creation.refreshEntries();
          const save = saves.get(id)!;
          attempt = save.next;
          save.next = undefined;
        }
        return true;
      } catch (cause) {
        patch(id, { saveError: toErrorMessage(cause) });
        if (cause instanceof CreationRequestError && cause.detail.code === 'revision-conflict') {
          attempts.delete(id);
          try {
            patch(id, { conflict: await requestCreation('readDocument', { workId: tab.workId, documentId: id }) });
          } catch (readError) {
            patch(id, { saveError: toErrorMessage(readError) });
          }
        }
        return false;
      } finally {
        patch(id, { saving: false });
        saves.delete(id);
      }
    });
    saves.set(id, { done });
    void done.then(succeeded => {
      const followUp = pendingAutoSaves.delete(id) && succeeded && autoSave.value;
      const current = find(id);
      if (!current || (!current.dirty && !attempts.has(id))) return;
      if (followUp && !current.saveError && !current.conflict && !current.recovery) {
        void saveDocument(id);
        return;
      }
      void persistRecovery(id);
    });
    return done;
  }
  async function saveDocument(id: string): Promise<boolean> {
    return (await saveSnapshot(id)) && !find(id)?.dirty;
  }
  async function saveAll() {
    for (const tab of tabs.value) if (!(await saveDocument(tab.id))) return false;
    return !hasUnsaved.value;
  }
  async function keepLocal(id: string) {
    const tab = find(id)!;
    if (!tab.conflict) return;
    patch(id, { document: tab.conflict, conflict: null, saveError: '' });
    await saveDocument(id);
  }
  async function acceptSaved(id: string) {
    const tab = find(id)!;
    if (!tab.conflict) return;
    await queue(id, () => discardRecoveryNow(tab));
    resetToDocument(id, tab.conflict);
  }
  /** 放弃未保存修改：清掉恢复草稿并回到正式稿；草稿清理失败时保留现状。 */
  async function discardChanges(id: string): Promise<boolean> {
    clearTimers(id);
    try {
      await queue(id, () => discardRecoveryNow(find(id)!));
    } catch (cause) {
      patch(id, { recoveryError: toErrorMessage(cause) });
      return false;
    }
    resetToDocument(id, find(id)!.document!);
    return true;
  }
  /** 最后一个视图离开前，结清撤回原文后仍在防抖期的清理；保留待作者选择的恢复草稿。 */
  async function finishEditing(id: string) {
    if (recoveryTimers.has(id)) await persistRecovery(id);
    else await queues.get(id);
    const tab = find(id);
    if (tab && !tab.dirty && !tab.recovery && tab.recoveryError)
      notifications.error(`《${tab.title}》的旧草稿清理失败`, tab.recoveryError);
    return !tab?.dirty && !tab?.saving;
  }
  /** 切换作品时丢弃全部计时与未完成的保存尝试。 */
  function reset() {
    clearAllTimers();
    attempts.clear();
  }
  onScopeDispose(clearAllTimers);

  return {
    hasUnsaved,
    updateBuffer,
    updateMetadata,
    persistRecovery,
    restoreRecovery,
    discardRecovery,
    saveDocument,
    saveSnapshot,
    saveAll,
    keepLocal,
    acceptSaved,
    discardChanges,
    clearTimers,
    reset,
    /** 这份文稿正在进行的保存。 */
    pendingSave: (id: string) => saves.get(id)?.done,
    finishEditing
  };
}

export type DocumentSaving = ReturnType<typeof useDocumentSaving>;

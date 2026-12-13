import { onScopeDispose, ref, shallowRef } from 'vue';

import type { Document, DraftState } from '@chaptale/creation/contracts';
import { countDocumentStats } from '@chaptale/creation/text';

import { DocumentBuffer } from './codemirror/document-buffer';
import { writingTiming } from './timing';
import type { EditorTab } from './types';

/** 打开的文稿：标签记录与各自的编辑缓冲，按文稿的稳定 ID 索引。 */
export function createOpenDocuments() {
  const tabs = shallowRef<EditorTab[]>([]);
  const bufferVersions = ref<Record<string, number>>({});
  const buffers = new Map<string, DocumentBuffer>();
  type Timer = ReturnType<typeof setTimeout>;
  const pendingStats = new Map<string, { idle: Timer; limit: Timer }>();

  function find(id: string) {
    return tabs.value.find(tab => tab.id === id);
  }
  function patch(id: string, fields: Partial<EditorTab>) {
    tabs.value = tabs.value.map(tab => (tab.id === id ? { ...tab, ...fields } : tab));
  }
  function bumpBufferVersion(id: string) {
    bufferVersions.value = { ...bufferVersions.value, [id]: (bufferVersions.value[id] ?? 0) + 1 };
  }

  /** 打开或重新载入正式稿时，旧缓冲尚未到期的统计一并失效。 */
  function replaceDocument(id: string, document: Document, draft?: DraftState) {
    cancelStats(id);
    buffers.set(id, new DocumentBuffer(document.content));
    patch(id, {
      document,
      title: document.title,
      format: document.format,
      attributes: document.attributes,
      status: 'ready',
      error: '',
      dirty: false,
      conflict: null,
      saveError: '',
      ...(draft && { draftVersion: draft.version, recovery: draft.draft }),
      stats: countDocumentStats(document.content, document.format),
      generation: find(id)!.generation + 1
    });
    bumpBufferVersion(id);
  }
  function remove(id: string) {
    cancelStats(id);
    buffers.delete(id);
    tabs.value = tabs.value.filter(tab => tab.id !== id);
  }
  function clear() {
    clearStatsTimers();
    buffers.clear();
    tabs.value = [];
  }

  function cancelStats(id: string) {
    const timers = pendingStats.get(id);
    if (!timers) return;
    clearTimeout(timers.idle);
    clearTimeout(timers.limit);
    pendingStats.delete(id);
  }
  function refreshStats(id: string) {
    cancelStats(id);
    patch(id, { stats: countDocumentStats(buffers.get(id)!.content, find(id)!.format) });
  }
  function scheduleStats(id: string) {
    // 只推迟停笔计时，连续输入的上限从本轮第一笔算起。到期才取正文，保存不等统计。
    const timers = pendingStats.get(id);
    clearTimeout(timers?.idle);
    const refresh = () => refreshStats(id);
    pendingStats.set(id, {
      idle: setTimeout(refresh, writingTiming.wordCountDelayMs),
      limit: timers?.limit ?? setTimeout(refresh, writingTiming.wordCountMaxWaitMs)
    });
  }
  function flushWordStats() {
    // 明细还显示目录和全书合计，需要同时更新其他标签的未保存字数。
    for (const id of pendingStats.keys()) refreshStats(id);
  }
  function clearStatsTimers() {
    for (const id of pendingStats.keys()) cancelStats(id);
  }
  onScopeDispose(clearStatsTimers);

  return {
    tabs,
    bufferVersions,
    buffers,
    find,
    patch,
    bumpBufferVersion,
    replaceDocument,
    remove,
    clear,
    scheduleStats,
    refreshStats,
    flushWordStats
  };
}

export type OpenDocuments = ReturnType<typeof createOpenDocuments>;

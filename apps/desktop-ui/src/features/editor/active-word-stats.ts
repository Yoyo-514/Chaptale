import { computed, type ComputedRef } from 'vue';

import type { Document } from '@chaptale/creation/contracts';
import { countDocumentStats, pickWordCount, type DocumentTextStats } from '@chaptale/creation/text';

import { useCreationStore, useTrashStore } from '@/features/creation';

import { useReadingStore } from './reading/store';
import { useReviewStore } from './review/store';
import { useEditorStore } from './store';
import {
  computeDirectoryTotals,
  computeFolderSubtotal,
  computeWorkTotals,
  emptyDocumentStats,
  entryStatsFallback,
  type FolderWordSubtotal,
  type WorkWordTotals
} from './word-count';

export interface ActiveWordStats {
  kind: 'edit' | 'reading' | 'review';
  title: string;
  format: Document['format'];
  count: number;
  stats: DocumentTextStats;
  /** 正文已读入并完成精确明细统计时为 true；文档仍在加载中为 false。 */
  exact: boolean;
  selection: { count: number; stats: DocumentTextStats } | null;
  review: {
    currentCount: number;
    candidateCount: number;
    delta: number;
    isNew: boolean;
    deleted: boolean;
  } | null;
  folder: FolderWordSubtotal | null;
  work: WorkWordTotals;
}

/** 汇总当前聚焦编辑组的实时字数统计：同步覆盖编辑、阅读翻章、审阅候选与选区状态。 */
export function useActiveWordStats(): ComputedRef<ActiveWordStats | null> {
  const creation = useCreationStore();
  const trash = useTrashStore();
  const editor = useEditorStore();
  const reading = useReadingStore();
  const review = useReviewStore();

  return computed<ActiveWordStats | null>(() => {
    if (creation.libraryOpen || trash.preview) return null;
    const mode = editor.wordCountMode;
    const entries = creation.entries;
    const openTabs = editor.tabs;

    if (editor.isSpecialActiveInGroup(editor.activeGroup)) {
      const tab = review.activeTab;
      if (!tab || tab.status !== 'ready' || !tab.review || tab.review.candidate.kind !== 'document') return null;
      // 显式读取版本号，使作者在审阅页手改候选正文时立即重算字数与差值。
      void review.editVersion;
      const { current, candidate, change } = tab.review;
      const deleted = change.deleted === true;
      const format = candidate.format ?? current?.format ?? 'txt';
      const candidateContent = deleted ? '' : (review.getState(tab.key)?.doc.toString() ?? candidate.content ?? '');
      const stats = countDocumentStats(candidateContent, format);
      const currentStats = current
        ? countDocumentStats(current.content ?? '', current.format ?? format)
        : emptyDocumentStats();
      const candidateCount = pickWordCount(stats, mode);
      const currentCount = pickWordCount(currentStats, mode);
      let folder = computeFolderSubtotal(entries, tab.entryId, mode, openTabs);
      if (!folder && candidate.parentId) {
        const parent = entries.find(entry => entry.id === candidate.parentId && entry.kind === 'directory');
        if (parent) {
          const totals = computeDirectoryTotals(entries, mode, openTabs);
          folder = { id: parent.id, title: parent.title, count: totals.get(parent.id) ?? 0 };
        }
      }
      return {
        kind: 'review',
        title: candidate.title,
        format,
        count: candidateCount,
        stats,
        exact: true,
        selection: null,
        review: {
          currentCount,
          candidateCount,
          delta: candidateCount - currentCount,
          isNew: current === null,
          deleted
        },
        folder,
        work: computeWorkTotals(entries, mode, openTabs)
      };
    }

    const tab = editor.activeTab;
    if (!tab) return null;

    const slot = reading.slotKey(editor.activeGroup, tab.id);
    const readingPos = reading.positions[slot];
    if (readingPos) {
      const loaded = reading.chapters[slot];
      const matched = loaded && loaded.id === readingPos.documentId ? loaded : null;
      const fallbackEntry = !matched
        ? entries.find(entry => entry.id === readingPos.documentId && entry.kind === 'document')
        : undefined;
      const targetId = matched?.id ?? fallbackEntry?.id ?? tab.id;
      const title = matched?.title ?? fallbackEntry?.title ?? tab.title;
      const format = matched?.format ?? fallbackEntry?.format ?? tab.format;
      const stats = matched?.stats ?? (fallbackEntry ? entryStatsFallback(fallbackEntry) : tab.stats);
      const exact = Boolean(matched);
      const selected = reading.selections[slot] ?? '';
      // 阅读视图的选区已是渲染后的纯可见文本，不再二次剥离 Markdown 标记。
      const selection = selected
        ? (() => {
            const selStats = countDocumentStats(selected, 'txt');
            return { count: pickWordCount(selStats, mode), stats: selStats };
          })()
        : null;
      return {
        kind: 'reading',
        title,
        format,
        count: pickWordCount(stats, mode),
        stats,
        exact,
        selection,
        review: null,
        folder: computeFolderSubtotal(entries, targetId, mode, openTabs),
        work: computeWorkTotals(entries, mode, openTabs)
      };
    }

    let selection: ActiveWordStats['selection'] = null;
    if (tab.status === 'ready') {
      void editor.bufferVersions[tab.id];
      const viewPos = editor.viewState(tab, editor.activeGroup);
      if (viewPos && viewPos.anchor !== viewPos.head) {
        const buffer = editor.getBuffer(tab.id);
        if (buffer) {
          const length = buffer.state.doc.length;
          const from = Math.min(viewPos.anchor, viewPos.head, length);
          const to = Math.min(Math.max(viewPos.anchor, viewPos.head), length);
          if (to > from) {
            const selStats = countDocumentStats(buffer.state.sliceDoc(from, to), tab.format);
            selection = { count: pickWordCount(selStats, mode), stats: selStats };
          }
        }
      }
    }

    return {
      kind: 'edit',
      title: tab.title,
      format: tab.format,
      count: pickWordCount(tab.stats, mode),
      stats: tab.stats,
      exact: tab.status === 'ready',
      selection,
      review: null,
      folder: computeFolderSubtotal(entries, tab.id, mode, openTabs),
      work: computeWorkTotals(entries, mode, openTabs)
    };
  });
}

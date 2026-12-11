export { useEditorStore } from './store';
export { useEditorContext } from './context';
export { useReviewStore } from './review/store';
export { useHistoryStore } from './history/store';
export { useReadingStore } from './reading/store';
export { useActiveWordStats, type ActiveWordStats } from './active-word-stats';
export {
  WORD_COUNT_MODE_OPTIONS,
  buildLiveTabCounts,
  computeDirectoryTotals,
  computeFolderSubtotal,
  computeWorkTotals,
  effectiveDocumentCount,
  formatWordCount,
  formatWordDelta,
  type FolderWordSubtotal,
  type WorkWordTotals
} from './word-count';
export type { EditorTab, RevealTarget } from './types';
export { default as EditorGroup } from './components/EditorGroup.vue';
export { default as WritingSettings } from './settings/WritingSettings.vue';

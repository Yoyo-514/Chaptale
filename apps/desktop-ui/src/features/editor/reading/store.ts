import { defineStore } from 'pinia';
import { ref, shallowRef, watch } from 'vue';

import type { Document, EditorGroupIndex } from '@chaptale/creation/contracts';
import type { DocumentTextStats } from '@chaptale/creation/text';

import { requestCreation, useCreationStore } from '@/features/creation';

import { useEditorStore } from '../store';

/** 阅读位置：读到的章节与正文偏移。 */
export interface ReadingPosition {
  documentId: string;
  offset: number;
}

/** 阅读视图当前加载章节的元数据与统计，随翻章和同文档编辑同步更新。 */
export interface ReadingChapterInfo {
  id: string;
  title: string;
  format: Document['format'];
  stats: DocumentTextStats;
}

export function readingSlotKey(groupIndex: EditorGroupIndex, tabId: string): string {
  return groupIndex === 0 ? tabId : `1:${tabId}`;
}

/** 按编辑组与标签记录阅读状态；切回编辑时交给所在组的文档视图定位。 */
export const useReadingStore = defineStore('reading', () => {
  const editor = useEditorStore();
  const creation = useCreationStore();
  const positions = ref<Record<string, ReadingPosition>>({});
  const chapters = shallowRef<Record<string, ReadingChapterInfo>>({});
  const selections = shallowRef<Record<string, string>>({});
  const viewports = new Map<string, HTMLElement>();

  function bindViewport(slot: string, element: HTMLElement | null) {
    if (element) viewports.set(slot, element);
    else viewports.delete(slot);
  }
  function setChapter(slot: string, info: ReadingChapterInfo) {
    chapters.value = { ...chapters.value, [slot]: info };
  }
  function setSelection(slot: string, text: string) {
    if ((selections.value[slot] ?? '') === text) return;
    if (!text) {
      const next = { ...selections.value };
      delete next[slot];
      selections.value = next;
      return;
    }
    selections.value = { ...selections.value, [slot]: text };
  }
  function selectedText(slot: string): string {
    const viewport = viewports.get(slot);
    const selection = typeof window === 'undefined' ? null : window.getSelection();
    if (!viewport || !selection || selection.isCollapsed) return '';
    return viewport.contains(selection.anchorNode) && viewport.contains(selection.focusNode)
      ? selection.toString()
      : '';
  }
  function stop(slot: string) {
    if (!(slot in positions.value)) return;
    const next = { ...positions.value };
    delete next[slot];
    positions.value = next;
    if (slot in chapters.value) {
      const nextChapters = { ...chapters.value };
      delete nextChapters[slot];
      chapters.value = nextChapters;
    }
    setSelection(slot, '');
    viewports.delete(slot);
  }

  // 标签从所在组关闭后清掉它的阅读状态，重新打开时回到编辑。
  watch(
    () =>
      editor.groups.map((group, index) =>
        group.tabs.map(tab => readingSlotKey(index as EditorGroupIndex, tab.documentId))
      ),
    groupSlots => {
      const valid = new Set(groupSlots.flat());
      for (const slot of Object.keys(positions.value)) {
        if (!valid.has(slot)) stop(slot);
      }
    },
    { deep: true }
  );

  /** 双栏合并回单栏时迁移保留组的阅读状态。 */
  function onGroupCollapsed(keptGroup: EditorGroupIndex) {
    const migrate = <T>(record: Record<string, T>) => {
      const next: Record<string, T> = {};
      for (const [key, value] of Object.entries(record)) {
        const isRight = key.startsWith('1:');
        if (keptGroup === 0 && !isRight) next[key] = value;
        else if (keptGroup === 1 && isRight) next[key.slice(2)] = value;
      }
      return next;
    };
    positions.value = migrate(positions.value);
    chapters.value = migrate(chapters.value);
    selections.value = migrate(selections.value);
  }

  /** 从当前编辑组的光标所在位置开始阅读。 */
  function start(tabId: string, groupIndex: EditorGroupIndex = editor.activeGroup) {
    const tab = editor.tabs.find(item => item.id === tabId)!;
    const slot = readingSlotKey(groupIndex, tabId);
    remember(slot, { documentId: tabId, offset: editor.viewState(tab, groupIndex)?.anchor ?? 0 });
  }
  function remember(slot: string, position: ReadingPosition) {
    positions.value = { ...positions.value, [slot]: position };
  }
  /** 已打开的章节读编辑区当前文字，其他章节读已保存正文。 */
  async function readChapter(
    documentId: string
  ): Promise<{ id: string; title: string; format: Document['format']; content: string }> {
    const tab = editor.tabs.find(item => item.id === documentId);
    const buffer = editor.getBuffer(documentId);
    if (tab?.status === 'ready' && buffer)
      return { id: tab.id, title: tab.title, format: tab.format, content: buffer.content };
    const document = await requestCreation('readDocument', { workId: creation.workId!, documentId });
    return { id: document.id, title: document.title, format: document.format, content: document.content };
  }
  /** 结束阅读，在当前编辑组打开或切到读到的章节并定位正文。 */
  async function edit(tabId: string, groupIndex: EditorGroupIndex = editor.activeGroup) {
    const slot = readingSlotKey(groupIndex, tabId);
    const { documentId, offset } = positions.value[slot]!;
    stop(slot);
    await editor.revealDocument(documentId, { offset }, groupIndex);
  }
  return {
    positions,
    chapters,
    selections,
    slotKey: readingSlotKey,
    start,
    stop,
    remember,
    setChapter,
    setSelection,
    onGroupCollapsed,
    bindViewport,
    selectedText,
    readChapter,
    edit
  };
});

import type { Entry } from '@chaptale/creation/contracts';
import { pickWordCount, type DocumentTextStats, type WordCountMode } from '@chaptale/creation/text';

import type { EditorTab } from './types';

export interface WordCountModeOption {
  value: WordCountMode;
  label: string;
  description: string;
}

export const WORD_COUNT_MODE_OPTIONS: readonly WordCountModeOption[] = [
  {
    value: 'words',
    label: '含标点按词',
    description: '中文单字与标点计 1 字，连续英文或数字计 1 词，不含空格'
  },
  {
    value: 'characters',
    label: '非空白全字符',
    description: '除空格与换行外的所有字符逐个计 1 字，贴近网文平台口径'
  }
];

const numberFormatter = new Intl.NumberFormat('zh-CN');

export function formatWordCount(count: number): string {
  return numberFormatter.format(count);
}

export function formatWordDelta(delta: number): string {
  if (delta > 0) return `+${formatWordCount(delta)}`;
  if (delta < 0) return `-${formatWordCount(Math.abs(delta))}`;
  return '0';
}

export function emptyDocumentStats(): DocumentTextStats {
  return { words: 0, characters: 0, wordsWithoutPunctuation: 0, paragraphs: 0 };
}

export function entryStatsFallback(entry: { wordCount: number; charCount: number }): DocumentTextStats {
  return {
    words: entry.wordCount,
    characters: entry.charCount,
    wordsWithoutPunctuation: 0,
    paragraphs: 0
  };
}

/** 构造已就绪打开标签的实时字数映射，供目录树、目录小计与全书统计保持同一口径。 */
export function buildLiveTabCounts(
  openTabs: readonly Pick<EditorTab, 'id' | 'status' | 'stats'>[],
  mode: WordCountMode
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tab of openTabs) {
    if (tab.status === 'ready') counts.set(tab.id, pickWordCount(tab.stats, mode));
  }
  return counts;
}

/** 单篇文档的有效字数：已打开且加载完成时优先取编辑区实时统计，否则取已保存条目统计。 */
export function effectiveDocumentCount(
  entry: Pick<Entry, 'id' | 'wordCount' | 'charCount'>,
  mode: WordCountMode,
  liveCounts?: ReadonlyMap<string, number>
): number {
  return liveCounts?.get(entry.id) ?? pickWordCount(entry, mode);
}

/**
 * 计算每个包含至少一份子孙文档的目录字数小计（O(N) 向上汇总）。
 * 空目录或仅含附件文件的目录不写入结果，避免在纯附件文件夹下出现多余的「0 字」。
 */
export function computeDirectoryTotals(
  entries: readonly Entry[],
  mode: WordCountMode,
  openTabs: readonly Pick<EditorTab, 'id' | 'status' | 'stats'>[] = []
): Map<string, number> {
  const byId = new Map<string, Entry>();
  for (const entry of entries) byId.set(entry.id, entry);
  const liveCounts = buildLiveTabCounts(openTabs, mode);
  const totals = new Map<string, number>();

  for (const entry of entries) {
    if (entry.kind !== 'document') continue;
    const count = effectiveDocumentCount(entry, mode, liveCounts);
    let parentId = entry.parentId;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      if (parent.kind === 'directory') {
        totals.set(parent.id, (totals.get(parent.id) ?? 0) + count);
      }
      parentId = parent.parentId;
    }
  }
  return totals;
}

export interface WorkWordTotals {
  manuscript: number;
  manuscriptDocs: number;
  resource: number;
  resourceDocs: number;
}

/** 汇总整部作品的文稿区与资料区总字数，实时纳入已打开未保存标签的改动。 */
export function computeWorkTotals(
  entries: readonly Entry[],
  mode: WordCountMode,
  openTabs: readonly Pick<EditorTab, 'id' | 'status' | 'stats'>[] = []
): WorkWordTotals {
  const liveCounts = buildLiveTabCounts(openTabs, mode);
  let manuscript = 0;
  let manuscriptDocs = 0;
  let resource = 0;
  let resourceDocs = 0;

  for (const entry of entries) {
    if (entry.kind !== 'document') continue;
    const count = effectiveDocumentCount(entry, mode, liveCounts);
    if (entry.section === 'resource') {
      resource += count;
      resourceDocs += 1;
    } else {
      manuscript += count;
      manuscriptDocs += 1;
    }
  }
  return { manuscript, manuscriptDocs, resource, resourceDocs };
}

export interface FolderWordSubtotal {
  id: string;
  title: string;
  count: number;
}

/** 当前文档所在直接父目录的小计；文档在根目录或尚未入树时返回 null。 */
export function computeFolderSubtotal(
  entries: readonly Entry[],
  targetEntryId: string,
  mode: WordCountMode,
  openTabs: readonly Pick<EditorTab, 'id' | 'status' | 'stats'>[] = []
): FolderWordSubtotal | null {
  const target = entries.find(entry => entry.id === targetEntryId);
  if (!target?.parentId) return null;
  const parent = entries.find(entry => entry.id === target.parentId && entry.kind === 'directory');
  if (!parent) return null;
  const totals = computeDirectoryTotals(entries, mode, openTabs);
  return {
    id: parent.id,
    title: parent.title,
    count: totals.get(parent.id) ?? 0
  };
}

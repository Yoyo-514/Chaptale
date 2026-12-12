import { computed, ref, type Ref } from 'vue';

import type { ChatEntryReference } from '@chaptale/agent-host/protocol';
import { isImageFile, type Entry } from '@chaptale/creation/contracts';

export interface DraftMentionMatch {
  /** 去掉前缀 `@` 后的搜索词。 */
  query: string;
  /** `@` 字符在草稿中的起始下标。 */
  start: number;
  /** 当前光标位置（不含），选中条目时替换 `[start, end)`。 */
  end: number;
}

export interface MentionCandidate {
  reference: ChatEntryReference;
  /** 相对分区根节点的目录路径，根目录条目为空字符串。 */
  parentPath: string;
  /** 是否为资料区图片文件，供图标展示。 */
  isImage: boolean;
}

/** 将响应式的引用对象转为纯数据对象，避免跨 Electron IPC 携带 Vue 代理。 */
export function cloneEntryReference(reference: ChatEntryReference): ChatEntryReference {
  return {
    workId: reference.workId,
    entryId: reference.entryId,
    title: reference.title,
    section: reference.section,
    kind: reference.kind,
    ...(reference.fileName !== undefined && { fileName: reference.fileName })
  };
}

export function toPlainEntryReferences(list: readonly ChatEntryReference[]): ChatEntryReference[] {
  return list.map(cloneEntryReference);
}

/** 只有 `@` 位于开头、空白或标点后才触发条目搜索，避免邮箱等词中 `@` 误触发。 */
function isMentionBoundary(char: string): boolean {
  return !/[\p{L}\p{N}_]/u.test(char);
}

/** 识别光标前是否处于 `@<query>` 作品条目搜索态；遇到空白即结束当前匹配。 */
export function matchDraftMention(draft: string, caret: number): DraftMentionMatch | null {
  const end = Math.max(0, Math.min(caret, draft.length));
  let index = end - 1;
  while (index >= 0) {
    const ch = draft[index]!;
    if (/\s/u.test(ch)) return null;
    if (ch === '@') {
      if (index > 0 && !isMentionBoundary(draft[index - 1]!)) return null;
      return { query: draft.slice(index + 1, end), start: index, end };
    }
    index -= 1;
  }
  return null;
}

/** 选中候选条目后移除草稿中对应的 `@query` 片段，返回更新后的文本与光标位置。 */
export function removeMentionToken(draft: string, match: DraftMentionMatch): { text: string; caret: number } {
  const before = draft.slice(0, match.start);
  const after = draft.slice(match.end);
  return { text: `${before}${after}`, caret: before.length };
}

export function entryReference(workId: string, entry: Entry): ChatEntryReference {
  return {
    workId,
    entryId: entry.id,
    title: entry.title,
    section: entry.section,
    kind: entry.kind,
    ...(entry.fileName && { fileName: entry.fileName })
  };
}

/** 按当前作品的文稿优先、目录树深度优先顺序构建可 `@` 提及的候选列表。 */
export function buildMentionCandidates(workId: string, entries: readonly Entry[]): MentionCandidate[] {
  const byParent = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = `${entry.section}:${entry.parentId ?? ''}`;
    const siblings = byParent.get(key);
    if (siblings) siblings.push(entry);
    else byParent.set(key, [entry]);
  }
  for (const siblings of byParent.values()) siblings.sort((a, b) => a.position - b.position);

  const candidates: MentionCandidate[] = [];
  function visit(section: Entry['section'], parentId: string | null, ancestors: string[]) {
    const siblings = byParent.get(`${section}:${parentId ?? ''}`) ?? [];
    for (const entry of siblings) {
      candidates.push({
        reference: entryReference(workId, entry),
        parentPath: ancestors.join(' / '),
        isImage: entry.kind === 'file' && isImageFile(entry)
      });
      if (entry.kind === 'directory') visit(section, entry.id, [...ancestors, entry.title]);
    }
  }
  visit('manuscript', null, []);
  visit('resource', null, []);
  return candidates;
}

/** 按标题前缀 > 标题包含 > 路径/文件名/分区包含排序筛选 `@` 候选条目。 */
export function filterMentionCandidates(candidates: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...candidates];
  const scored: { candidate: MentionCandidate; rank: number }[] = [];
  for (const candidate of candidates) {
    const title = candidate.reference.title.toLowerCase();
    const pathText = candidate.parentPath.toLowerCase();
    const fileName = candidate.reference.fileName?.toLowerCase() ?? '';
    const sectionLabel = candidate.reference.section === 'resource' ? '资料' : '文稿';
    if (title.startsWith(normalized)) scored.push({ candidate, rank: 0 });
    else if (title.includes(normalized)) scored.push({ candidate, rank: 1 });
    else if (pathText.includes(normalized) || fileName.includes(normalized) || sectionLabel.includes(normalized)) {
      scored.push({ candidate, rank: 2 });
    }
  }
  scored.sort((a, b) => a.rank - b.rank);
  return scored.map(item => item.candidate);
}

/** 按会话草稿键管理待发 `@` 引用芯片，同一作品条目自动去重。 */
export function useComposerReferences(draftKey: Readonly<Ref<string>>) {
  const map = ref<Record<string, ChatEntryReference[]>>({});

  const current = computed<ChatEntryReference[]>(() => map.value[draftKey.value] ?? []);

  function add(reference: ChatEntryReference, key = draftKey.value) {
    const nextItem = cloneEntryReference(reference);
    const list = map.value[key] ?? [];
    const index = list.findIndex(item => item.workId === nextItem.workId && item.entryId === nextItem.entryId);
    const nextList = index === -1 ? [...list, nextItem] : list.map((item, i) => (i === index ? nextItem : item));
    map.value = { ...map.value, [key]: nextList };
  }

  function addMany(references: readonly ChatEntryReference[], key = draftKey.value) {
    for (const reference of references) add(reference, key);
  }

  function remove(entryId: string, key = draftKey.value) {
    const list = map.value[key];
    if (!list?.length) return;
    const filtered = list.filter(item => item.entryId !== entryId);
    if (filtered.length === list.length) return;
    const next = { ...map.value };
    if (filtered.length) next[key] = filtered;
    else delete next[key];
    map.value = next;
  }

  function clear(key = draftKey.value) {
    if (!(key in map.value)) return;
    const next = { ...map.value };
    delete next[key];
    map.value = next;
  }

  function migrate(fromKey: string, toKey: string) {
    const existing = map.value[fromKey];
    if (!existing?.length) return;
    const next = { ...map.value, [toKey]: existing };
    delete next[fromKey];
    map.value = next;
  }

  return {
    current,
    has: (key: string) => Boolean(map.value[key]?.length),
    add,
    addMany,
    remove,
    clear,
    migrate
  };
}

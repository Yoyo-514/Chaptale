import type { EditorState } from '@codemirror/state';

import type { ChatEntryReference, EditorContext } from '@chaptale/agent-host/protocol';

import { useCreationStore, useTrashStore } from '@/features/creation';

import { useCheckStore } from './check/store';
import { useHistoryStore } from './history/store';
import { useReadingStore } from './reading/store';
import { serializeLike } from './review/chunk-range';
import { useReviewStore } from './review/store';
import { useEditorStore } from './store';

/** CodeMirror 的换行已规范化，按行映射回实际稿件，保留选区的换行与字符。 */
export function selectedText(state: EditorState, content: string): string | undefined {
  const selection = state.selection.main;
  if (selection.empty) return undefined;
  const starts = [content.startsWith('\uFEFF') && state.doc.sliceString(0, 1) !== '\uFEFF' ? 1 : 0];
  for (const match of content.matchAll(/\r\n?|\n/g)) starts.push(match.index + match[0].length);
  const offset = (position: number) => {
    const line = state.doc.lineAt(position);
    return starts[line.number - 1] + position - line.from;
  };
  return content.slice(offset(selection.from), offset(selection.to));
}

export interface PreparedEditorContext {
  ok: boolean;
  context?: EditorContext;
  references?: ChatEntryReference[];
}

/** 仅感知当前聚焦编辑组的正式文稿、资料、阅读页或本会话审阅标签；存在未保存手改时先弹窗询问保存。 */
export function useEditorContext() {
  const creation = useCreationStore();
  const editor = useEditorStore();
  const review = useReviewStore();
  const history = useHistoryStore();
  const check = useCheckStore();
  const trash = useTrashStore();
  const reading = useReadingStore();

  /** 收集并一次性提示保存本次发送涉及的全部未保存文稿与本会话审阅标签。 */
  async function saveDirtyTargets(
    dirtyReviews: Map<string, { key: string; title: string }>,
    dirtyDocs: Map<string, { id: string; title: string }>
  ): Promise<boolean> {
    const titles = [
      ...new Set([
        ...[...dirtyReviews.values()].map(item => item.title),
        ...[...dirtyDocs.values()].map(item => item.title)
      ])
    ];
    if (!titles.length) return true;
    const choice = await editor.promptUnsaved(titles, false);
    if (choice !== 'save') return false;
    for (const item of dirtyReviews.values()) {
      if (!(await review.save(item.key))) return false;
    }
    for (const item of dirtyDocs.values()) {
      if (!(await editor.saveDocument(item.id))) return false;
    }
    return true;
  }

  function collectDirtyReferences(
    sessionId: string | null,
    references: readonly ChatEntryReference[] | undefined,
    dirtyReviews: Map<string, { key: string; title: string }>,
    dirtyDocs: Map<string, { id: string; title: string }>
  ) {
    if (!references?.length) return;
    for (const ref of references) {
      if (ref.kind !== 'document') continue;
      const reviewing = sessionId
        ? review.tabs.find(
            item => item.sessionId === sessionId && item.workId === ref.workId && item.entryId === ref.entryId
          )
        : undefined;
      if (reviewing?.dirty) dirtyReviews.set(reviewing.key, { key: reviewing.key, title: reviewing.title });
      const opened = editor.tabs.find(item => item.workId === ref.workId && item.id === ref.entryId);
      if (opened?.dirty) dirtyDocs.set(opened.id, { id: opened.id, title: opened.title });
    }
  }

  function refreshReferences(references: readonly ChatEntryReference[] | undefined): ChatEntryReference[] | undefined {
    if (!references?.length) return undefined;
    return references.map<ChatEntryReference>(ref => {
      const latestDoc = editor.tabs.find(item => item.workId === ref.workId && item.id === ref.entryId);
      const latestEntry =
        creation.workId === ref.workId ? creation.entries.find(item => item.id === ref.entryId) : undefined;
      return {
        workId: ref.workId,
        entryId: ref.entryId,
        title: latestDoc?.title ?? latestEntry?.title ?? ref.title,
        section: ref.section,
        kind: ref.kind,
        ...(ref.fileName !== undefined && { fileName: ref.fileName })
      };
    });
  }

  async function prepareAll(
    sessionId: string | null,
    quoted?: EditorContext,
    references?: readonly ChatEntryReference[]
  ): Promise<PreparedEditorContext> {
    const dirtyReviews = new Map<string, { key: string; title: string }>();
    const dirtyDocs = new Map<string, { id: string; title: string }>();

    let resolveContext: () => EditorContext | undefined = () => undefined;

    if (quoted) {
      const reviewing = sessionId
        ? review.tabs.find(item => item.sessionId === sessionId && item.entryId === quoted.entryId)
        : undefined;
      if (reviewing?.dirty) dirtyReviews.set(reviewing.key, { key: reviewing.key, title: reviewing.title });
      const opened = editor.tabs.find(item => item.id === quoted.entryId);
      if (opened?.dirty) dirtyDocs.set(opened.id, { id: opened.id, title: opened.title });
      resolveContext = () => {
        const latestDoc = editor.tabs.find(item => item.id === quoted.entryId);
        const latestEntry = creation.entries.find(item => item.id === quoted.entryId);
        return {
          ...quoted,
          title: latestDoc?.title ?? latestEntry?.title ?? quoted.title
        };
      };
    } else if (!creation.libraryOpen && !trash.preview?.document) {
      const groupIndex = editor.activeGroup;
      if (editor.isSpecialActiveInGroup(groupIndex)) {
        const reviewing = !check.activeTab && !history.activeTab ? review.activeTab : undefined;
        if (reviewing && reviewing.sessionId === sessionId) {
          const initialCandidate = reviewing.review?.candidate;
          const initialState = review.getState(reviewing.key);
          const selection =
            initialState && initialCandidate?.kind === 'document' && initialCandidate.content !== null
              ? selectedText(
                  initialState,
                  reviewing.dirty ? serializeLike(initialState.doc, initialCandidate.content) : initialCandidate.content
                )
              : undefined;
          if (reviewing.dirty) dirtyReviews.set(reviewing.key, { key: reviewing.key, title: reviewing.title });
          resolveContext = () => {
            const latest = review.tabs.find(item => item.key === reviewing.key) ?? reviewing;
            return {
              workId: latest.workId,
              entryId: latest.entryId,
              title: latest.title,
              section: latest.section,
              ...(selection && { selection })
            };
          };
        }
      } else {
        const tab = editor.activeTab;
        if (tab) {
          const readingSlot = reading.slotKey(groupIndex, tab.id);
          const position = reading.positions[readingSlot];
          if (position) {
            const opened = editor.tabs.find(item => item.id === position.documentId);
            if (opened?.dirty) dirtyDocs.set(opened.id, { id: opened.id, title: opened.title });
            resolveContext = () => {
              const latestOpened = editor.tabs.find(item => item.id === position.documentId);
              const entry = creation.entries.find(item => item.id === position.documentId);
              const selection = reading.selectedText(readingSlot) || undefined;
              return {
                workId: tab.workId,
                entryId: position.documentId,
                title: latestOpened?.title ?? entry?.title ?? tab.title,
                section: entry?.section ?? tab.document?.section ?? 'manuscript',
                ...(selection && { selection })
              };
            };
          } else {
            if (tab.dirty) dirtyDocs.set(tab.id, { id: tab.id, title: tab.title });
            resolveContext = () => {
              const latest = editor.tabs.find(item => item.id === tab.id) ?? tab;
              const buffer = latest.status === 'ready' ? editor.getBuffer(latest.id) : undefined;
              const state = latest.status === 'ready' ? editor.selectionState(latest.id, groupIndex) : undefined;
              const selection = buffer && state ? selectedText(state, buffer.content) : undefined;
              return {
                workId: latest.workId,
                entryId: latest.id,
                title: latest.title,
                section:
                  latest.document?.section ??
                  creation.entries.find(entry => entry.id === latest.id)?.section ??
                  'manuscript',
                ...(selection && { selection })
              };
            };
          }
        }
      }
    }

    collectDirtyReferences(sessionId, references, dirtyReviews, dirtyDocs);
    if (!(await saveDirtyTargets(dirtyReviews, dirtyDocs))) return { ok: false };

    const context = resolveContext();
    const refreshedReferences = refreshReferences(references);
    return {
      ok: true,
      ...(context && { context: JSON.parse(JSON.stringify(context)) as EditorContext }),
      ...(refreshedReferences?.length && {
        references: JSON.parse(JSON.stringify(refreshedReferences)) as ChatEntryReference[]
      })
    };
  }

  return {
    prepare: prepareAll
  };
}

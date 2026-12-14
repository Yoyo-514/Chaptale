import { history, invertedEffects, isolateHistory, redo, undo } from '@codemirror/commands';
import { diff } from '@codemirror/merge';
import {
  Annotation,
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
  type Text,
  type TransactionSpec
} from '@codemirror/state';

import type { Document } from '@chaptale/creation/contracts';
import { countDocumentBlock } from '@chaptale/creation/text';

import { emptyDocumentStats } from '../word-count';

type LineFormat = { bom: boolean; preferred: string; separators: readonly string[] };
const restoreLineFormat = StateEffect.define<LineFormat>();
export const controlledEdit = Annotation.define<boolean>();
export const peerSync = Annotation.define<boolean>();

export interface BufferPeer {
  syncDoc(spec: TransactionSpec): void;
  syncLock(locked: boolean): void;
  notifyChange?(): void;
}

export function lockExtensions(locked: boolean): Extension {
  return locked
    ? [
        EditorState.readOnly.of(true),
        EditorState.transactionFilter.of(change =>
          change.docChanged && !change.annotation(controlledEdit) ? [] : change
        )
      ]
    : [];
}

const lineFormat = StateField.define<LineFormat>({
  create: () => ({ bom: false, preferred: '\n', separators: [] }),
  update(value, transaction) {
    // 合并的撤销按「较新到较旧」排列效果，最后一个才是整组之前的格式。
    const restored = transaction.effects.findLast(effect => effect.is(restoreLineFormat));
    if (restored) return restored.value;
    if (!transaction.docChanged) return value;
    let separators: string[] | undefined;
    let offset = 0;
    transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
      const first = transaction.startState.doc.lineAt(from).number - 1;
      const removed = transaction.startState.doc.lineAt(to).number - first - 1;
      const added = inserted.lines - 1;
      if (!removed && !added) return;
      separators ??= [...value.separators];
      const replacement = Array.from({ length: added }, (_, index) =>
        index < removed ? value.separators[first + index] : value.preferred
      );
      const index = first + offset;
      separators = separators.slice(0, index).concat(replacement, separators.slice(index + removed));
      offset += added - removed;
    });
    return separators ? { ...value, separators } : value;
  }
});

function parseLineFormat(content: string): LineFormat {
  const separators = [...content.matchAll(/\r\n?|\n/g)].map(match => match[0]);
  const counts = new Map<string, number>();
  let preferred = '\n';
  let maximum = 0;
  for (const separator of separators) {
    const count = (counts.get(separator) ?? 0) + 1;
    counts.set(separator, count);
    if (count > maximum) {
      maximum = count;
      preferred = separator;
    }
  }
  return { bom: content.startsWith('\uFEFF'), preferred, separators };
}

function serializeDocument(state: EditorState, first = 1, last = state.doc.lines): string {
  const format = state.field(lineFormat);
  const parts: string[] = [];
  if (first === 1 && format.bom) parts.push('\uFEFF');
  let line = first;
  for (const text of state.doc.iterLines(first, last + 1)) {
    parts.push(text);
    if (line < state.doc.lines) parts.push(format.separators[line - 1] ?? format.preferred);
    line += 1;
  }
  return parts.join('');
}

function* textLeaves(text: Text): Generator<Text> {
  if (text.children) {
    for (const child of text.children) yield* textLeaves(child);
  } else yield text;
}

type SourceBlock = { leaves: Text[]; first: number; last: number; layout: LineFormat };

/** CodeMirror 将单独的 CR 也视为换行，全文统计只按 LF / CRLF 分段。跨过 CR 的叶块要一起计数。 */
function* sourceBlocks(state: EditorState): Generator<SourceBlock> {
  const layout = state.field(lineFormat);
  let leaves: Text[] | undefined;
  let first = 1;
  let last = 0;
  for (const leaf of textLeaves(state.doc)) {
    if (leaves) leaves.push(leaf);
    else leaves = [leaf];
    last += leaf.lines;
    if (layout.separators[last - 1] === '\r') continue;
    yield { leaves, first, last, layout };
    leaves = undefined;
    first = last + 1;
  }
}

/** 编辑器里的文本块不含 BOM 和原始换行。块移动或换行记录更换时，只比较该块对应的格式。 */
function sameSource(a: SourceBlock, b: SourceBlock) {
  if (a.leaves.length !== b.leaves.length || a.leaves.some((leaf, i) => leaf !== b.leaves[i])) return false;
  if (a.layout === b.layout && a.first === b.first) return true;
  if ((a.first === 1 && a.layout.bom) !== (b.first === 1 && b.layout.bom)) return false;
  for (let i = 0; i <= a.last - a.first; i += 1) {
    if (a.layout.separators[a.first - 1 + i] !== b.layout.separators[b.first - 1 + i]) return false;
  }
  return true;
}

type CountedBlock = {
  source: SourceBlock;
  format: Document['format'];
  incomingFence: string | null;
  result: ReturnType<typeof countDocumentBlock>;
};

/** 每份文档共享唯一正文状态、原始换行与撤销历史；双编辑组挂载多个视图时实时同步正文并保留各自光标。 */
export class DocumentBuffer {
  state: EditorState;
  private baseline: EditorState;
  private lockedState = false;
  private readonly viewConfig = new Compartment();
  private readonly lockConfig = new Compartment();
  private readonly peers = new Set<BufferPeer>();
  private counts = new Map<Text, CountedBlock>();

  constructor(content: string, extensions: Extension = []) {
    const format = parseLineFormat(content);
    this.state = EditorState.create({
      doc: format.bom ? content.slice(1) : content,
      extensions: [
        lineFormat.init(() => format),
        history(),
        this.lockConfig.of([]),
        invertedEffects.of(transaction =>
          transaction.docChanged || transaction.effects.some(effect => effect.is(restoreLineFormat))
            ? [restoreLineFormat.of(transaction.startState.field(lineFormat))]
            : []
        ),
        this.viewConfig.of(extensions)
      ]
    });
    this.baseline = this.state;
  }

  get isLocked() {
    return this.lockedState;
  }

  update(state: EditorState) {
    this.state = state;
  }

  configure(extensions: Extension) {
    this.state = this.state.update({ effects: this.viewConfig.reconfigure(extensions) }).state;
  }

  attachPeer(peer: BufferPeer) {
    this.peers.add(peer);
    return () => {
      this.peers.delete(peer);
    };
  }

  /** 将任一挂载视图产生的正文变更写入权威缓冲，并广播给其他分栏视图。 */
  applyViewTransaction(transaction: Transaction, source: BufferPeer) {
    if (transaction.annotation(peerSync) || !transaction.docChanged) return;
    const annotations: Annotation<unknown>[] = [];
    if (transaction.annotation(controlledEdit)) annotations.push(controlledEdit.of(true));
    const isolated = transaction.annotation(isolateHistory);
    if (isolated) annotations.push(isolateHistory.of(isolated));
    const event = transaction.annotation(Transaction.userEvent);
    if (event) annotations.push(Transaction.userEvent.of(event));
    const time = transaction.annotation(Transaction.time);
    if (time !== undefined) annotations.push(Transaction.time.of(time));
    const formatEffects = transaction.effects.filter(effect => effect.is(restoreLineFormat));
    this.state = this.state.update({
      changes: transaction.changes,
      effects: formatEffects,
      annotations
    }).state;
    for (const peer of this.peers) {
      if (peer !== source) {
        peer.syncDoc({
          changes: transaction.changes,
          annotations: [peerSync.of(true), controlledEdit.of(true)]
        });
      }
    }
  }

  private runHistoryCommand(
    command: typeof undo,
    source?: BufferPeer,
    dispatchSource?: (spec: TransactionSpec) => void
  ): boolean {
    return command({
      state: this.state,
      dispatch: transaction => {
        this.state = transaction.state;
        dispatchSource?.({
          changes: transaction.changes,
          selection: { anchor: transaction.state.selection.main.anchor, head: transaction.state.selection.main.head },
          scrollIntoView: true,
          annotations: [peerSync.of(true), controlledEdit.of(true)]
        });
        for (const peer of this.peers) {
          if (peer !== source) {
            peer.syncDoc({
              changes: transaction.changes,
              annotations: [peerSync.of(true), controlledEdit.of(true)]
            });
          }
        }
        source?.notifyChange?.();
      }
    });
  }

  undoFromView(source?: BufferPeer, dispatchSource?: (spec: TransactionSpec) => void): boolean {
    return this.runHistoryCommand(undo, source, dispatchSource);
  }

  redoFromView(source?: BufferPeer, dispatchSource?: (spec: TransactionSpec) => void): boolean {
    return this.runHistoryCommand(redo, source, dispatchSource);
  }

  setLocked(locked: boolean) {
    this.lockedState = locked;
    this.state = this.state.update({ effects: this.lockConfig.reconfigure(lockExtensions(locked)) }).state;
    for (const peer of this.peers) peer.syncLock(locked);
  }

  replaceContent(content: string, isolated = false) {
    const format = parseLineFormat(content);
    const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const transaction = this.state.update({
      changes: diff(this.state.doc.toString(), normalized).map(change => ({
        from: change.fromA,
        to: change.toA,
        insert: normalized.slice(change.fromB, change.toB)
      })),
      effects: restoreLineFormat.of(format),
      annotations: [controlledEdit.of(true), ...(isolated ? [isolateHistory.of('full')] : [])],
      userEvent: 'input'
    });
    this.state = transaction.state;
    for (const peer of this.peers) {
      peer.syncDoc({
        changes: transaction.changes,
        annotations: [peerSync.of(true), controlledEdit.of(true)]
      });
    }
  }

  /** 保存请求发出前划分撤销记录，后续输入可单独撤销回这份快照。 */
  prepareSave(): EditorState {
    this.state = this.state.update({ annotations: isolateHistory.of('full') }).state;
    return this.state;
  }

  markSaved(sentState: EditorState) {
    this.baseline = sentState;
  }

  get dirty() {
    if (!this.state.doc.eq(this.baseline.doc)) return true;
    const current = this.state.field(lineFormat);
    const saved = this.baseline.field(lineFormat);
    return (
      current.bom !== saved.bom ||
      current.separators.length !== saved.separators.length ||
      current.separators.some((separator, index) => separator !== saved.separators[index])
    );
  }

  /** 分栏共用最近一次统计。沿文稿顺序传递围栏，只有原文和进入块时的语境都相同才复用。 */
  countStats(format: Document['format']) {
    const next = new Map<Text, CountedBlock>();
    const total = emptyDocumentStats();
    let fence: string | null = null;
    for (const source of sourceBlocks(this.state)) {
      const key = source.leaves[0];
      const block = this.counts.get(key);
      const result: CountedBlock['result'] =
        block?.format === format && block.incomingFence === fence && sameSource(block.source, source)
          ? block.result
          : countDocumentBlock(serializeDocument(this.state, source.first, source.last), format, fence);
      next.set(key, { source, format, incomingFence: fence, result });
      const { stats } = result;
      total.words += stats.words;
      total.characters += stats.characters;
      total.wordsWithoutPunctuation += stats.wordsWithoutPunctuation;
      total.paragraphs += stats.paragraphs;
      fence = result.fence;
    }
    this.counts = next;
    return total;
  }

  get content() {
    return serializeDocument(this.state);
  }
}

import { flushPromises } from '@vue/test-utils';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, Document } from '@chaptale/creation/contracts';
import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { useCreationStore } from '@/features/creation';
import { useNotificationStore } from '@/features/notifications';
import { useSettingsStore } from '@/features/settings';

import { useEditorContext } from '../context';
import { useEditorStore } from '../store';
import { writingTiming } from '../timing';

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function value<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

let root: string;
let author: CreationApplication;
let pinia: Pinia;
let creation: ReturnType<typeof useCreationStore>;
let settings: ReturnType<typeof useSettingsStore>;
let editor: ReturnType<typeof useEditorStore>;
let workId: string;
let documentId: string;
let autoSaveSetting = false;
let interceptor: ((method: string, input: unknown) => Promise<void> | void) | undefined;
const recordedRequests: string[] = [];

function formal(): Document {
  return value(author.executeAuthor({ method: 'readDocument', input: { workId, documentId } }));
}

function draftState() {
  return value(author.executeAuthor({ method: 'readDraftState', input: { workId, documentId } }));
}

function editContent(content: string) {
  const buffer = editor.getBuffer(documentId)!;
  buffer.replaceContent(content);
  editor.updateBuffer(documentId, buffer);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-editor-saving-'));
  author = new CreationApplication(await openCreationStorage({ rootDir: root }));
  autoSaveSetting = false;
  interceptor = undefined;
  recordedRequests.length = 0;

  workId = value(
    author.executeAuthor({
      method: 'createWork',
      input: { commandId: crypto.randomUUID(), title: '长夜行', kind: 'novel' }
    })
  ).id;
  documentId = value(
    author.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: crypto.randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '序章',
        format: 'txt',
        content: '原文'
      }
    })
  ).id;

  const settingsState = () => ({
    settings: { version: 1 as const, editor: { autoSave: autoSaveSetting }, theme: 'light' as const },
    paths: { rootDir: root, settingsPath: join(root, 'settings.json') }
  });
  const client: Omit<
    ChaptaleDesktopApi['creation'],
    'selectPaths' | 'selectPackageSavePath' | 'fileAction' | 'readFile' | 'pathForFile' | 'addFileData'
  > = {
    request: async (method, input) => {
      recordedRequests.push(method);
      await interceptor?.(method, input);
      return author.execute({ method, input: structuredClone(input) });
    },
    subscribe: listener => author.subscribe(listener),
    onDisconnected: () => () => {}
  };
  Object.defineProperty(window, 'chaptaleDesktop', {
    configurable: true,
    value: {
      creation: client,
      settings: {
        getState: async () => settingsState(),
        update: async (patch: { editor?: { autoSave?: boolean } }) => {
          if (patch.editor?.autoSave !== undefined) autoSaveSetting = patch.editor.autoSave;
          return settingsState();
        },
        openConfigDir: async () => undefined
      }
    }
  });

  pinia = createPinia();
  setActivePinia(pinia);
  settings = useSettingsStore();
  await settings.load();
  creation = useCreationStore();
  await creation.connect();
  await creation.openWork(workId);
  editor = useEditorStore();
  await editor.openDocument(documentId);
});

afterEach(async () => {
  vi.useRealTimers();
  disposePinia(pinia);
  author.close();
  Reflect.deleteProperty(window, 'chaptaleDesktop');
  await rm(root, { recursive: true, force: true });
});

it('连续输入立即标记修改，停笔 300 毫秒后才显示最新字数，期间保存不等统计也不取消刷新', async () => {
  vi.useFakeTimers();
  editContent('原文甲');
  expect(editor.activeTab?.dirty).toBe(true);
  expect(editor.activeTab?.stats.words).toBe(2);
  await vi.advanceTimersByTimeAsync(200);
  editContent('原文甲乙');
  expect(await editor.saveDocument(documentId)).toBe(true);
  expect(formal().content).toBe('原文甲乙');
  expect(editor.activeTab?.dirty).toBe(false);

  await vi.advanceTimersByTimeAsync(299);
  expect(editor.activeTab?.stats.words).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(editor.activeTab?.stats.words).toBe(4);
});

it('持续输入满一秒刷新一次最新字数，随后停笔仍按最后一次输入计时', () => {
  vi.useFakeTimers();
  editContent('原文甲');
  for (const text of ['原文甲乙', '原文甲乙丙', '原文甲乙丙丁', '原文甲乙丙丁戊']) {
    vi.advanceTimersByTime(200);
    editContent(text);
  }
  vi.advanceTimersByTime(199);
  expect(editor.activeTab?.stats.words).toBe(2);
  vi.advanceTimersByTime(1);
  expect(editor.activeTab?.stats.words).toBe(7);

  editContent('收笔了');
  vi.advanceTimersByTime(299);
  expect(editor.activeTab?.stats.words).toBe(7);
  vi.advanceTimersByTime(1);
  expect(editor.activeTab?.stats.words).toBe(3);
});

it('保存后立即关页，未到期的统计不会再访问已关闭的文稿', async () => {
  vi.useFakeTimers();
  editContent('关页前的正文');
  expect(await editor.saveDocument(documentId)).toBe(true);
  await editor.closeTab(documentId);
  await vi.advanceTimersByTimeAsync(writingTiming.wordCountMaxWaitMs);
  expect(editor.tabs).toHaveLength(0);
  await editor.openDocument(documentId);
  expect(editor.activeTab?.stats.words).toBe(6);
});

it('恢复跨段 Markdown 草稿时立即更新统计，正式保存与重开后口径一致', async () => {
  const content = '# 春风\r\n' + '**雨**\r\n'.repeat(96) + 'Alice。';
  const original = formal();
  value(
    author.executeAuthor({
      method: 'writeDraft',
      input: {
        workId,
        documentId,
        title: original.title,
        expectedRevisionId: original.revisionId,
        draftId: crypto.randomUUID(),
        expectedDraftVersion: null,
        format: 'markdown',
        content
      }
    })
  );
  await editor.reloadDocument(documentId);
  expect(editor.activeTab?.recovery?.content).toBe(content);
  expect(editor.activeTab?.stats.words).toBe(2);

  vi.useFakeTimers();
  editor.restoreRecovery(documentId);
  const expected = { words: 100, characters: 104, wordsWithoutPunctuation: 99, paragraphs: 98 };
  expect(editor.activeTab?.stats).toEqual(expected);
  expect(await editor.saveDocument(documentId)).toBe(true);
  expect(formal()).toMatchObject({ content, wordCount: 100, charCount: 104 });
  await editor.closeTab(documentId);
  await editor.openDocument(documentId);
  expect(editor.activeTab?.stats).toEqual(expected);
});

it('恢复草稿写入挂起期间按保存再输入时，只正式提交保存时刻的快照并保留撤销边界', async () => {
  const firstDraftGate = createDeferred();
  let blockedFirstDraft = false;
  interceptor = async method => {
    if (method === 'writeDraft' && !blockedFirstDraft) {
      blockedFirstDraft = true;
      await firstDraftGate.promise;
    }
  };

  editContent('版本 A');
  const recovery = editor.persistRecovery(documentId);
  // 此时草稿写入正挂起；按下保存后立刻继续输入 B。
  const save = editor.saveDocument(documentId);
  editContent('版本 AB');

  firstDraftGate.resolve();
  await recovery;
  expect(await save).toBe(false);
  await flushPromises();

  expect(formal().content).toBe('版本 A');
  expect(editor.activeTab?.dirty).toBe(true);
  const buffer = editor.getBuffer(documentId)!;
  expect(buffer.content).toBe('版本 AB');
  expect(buffer.undoFromView()).toBe(true);
  expect(buffer.content).toBe('版本 A');
  expect(buffer.dirty).toBe(false);
});

it('前一次保存仍在途时到期的自动保存不丢失，前一次完成后自动按新修订再保存', async () => {
  vi.useFakeTimers();
  await editor.setAutoSave(true);

  const firstSaveGate = createDeferred();
  let saveCalls = 0;
  interceptor = async method => {
    if (method === 'saveDocument') {
      saveCalls += 1;
      if (saveCalls === 1) await firstSaveGate.promise;
    }
  };

  editContent('自动保存 A');
  const firstSave = editor.saveDocument(documentId);
  await flushPromises();
  expect(saveCalls).toBe(1);

  // A 尚未返回时继续输入 B，并等自动保存定时器到期。
  editContent('自动保存 B');
  await vi.advanceTimersByTimeAsync(writingTiming.autoSaveDelayMs);
  expect(saveCalls).toBe(1);

  // 释放 A 后无需再按键，应自动补发 B 的正式保存。
  firstSaveGate.resolve();
  await firstSave;
  await vi.waitFor(() => expect(formal().content).toBe('自动保存 B'));
  expect(saveCalls).toBe(2);
  expect(editor.activeTab?.dirty).toBe(false);
});

it('前一次保存失败时，不因排队中的自动保存意图继续盲目重试', async () => {
  vi.useFakeTimers();
  await editor.setAutoSave(true);

  const firstSaveGate = createDeferred();
  let saveCalls = 0;
  interceptor = async method => {
    if (method === 'saveDocument') {
      saveCalls += 1;
      if (saveCalls === 1) {
        await firstSaveGate.promise;
        throw new Error('磁盘只读');
      }
    }
  };

  editContent('版本 A');
  const firstSave = editor.saveDocument(documentId);
  await flushPromises();
  editContent('版本 B');
  await vi.advanceTimersByTimeAsync(writingTiming.autoSaveDelayMs);

  firstSaveGate.resolve();
  expect(await firstSave).toBe(false);
  await flushPromises();

  expect(saveCalls).toBe(1);
  expect(editor.activeTab?.saveError).toContain('磁盘只读');
});

it('连续保存只合并等待中的快照，继续输入的内容留作草稿', async () => {
  const gate = createDeferred();
  const submitted: string[] = [];
  interceptor = async (method, input) => {
    if (method !== 'saveDocument') return;
    submitted.push((input as Document).content);
    await gate.promise;
  };
  editContent('甲');
  const first = editor.saveDocument(documentId);
  editContent('甲乙');
  const second = editor.saveDocument(documentId);
  editContent('甲乙丙');
  const last = editor.saveDocument(documentId);
  editContent('甲乙丙丁');
  gate.resolve();
  await Promise.all([first, second, last]);
  await editor.persistRecovery(documentId);
  expect(submitted).toEqual(['甲', '甲乙丙']);
  expect(formal().content).toBe('甲乙丙');
  expect(draftState().draft?.content).toBe('甲乙丙丁');
  expect(editor.activeTab?.dirty).toBe(true);
});

it('正式保存期间撤回原文并再次保存，最终以原文作为新的保存点', async () => {
  editContent('改过');
  const first = editor.saveDocument(documentId);
  editContent('原文');
  const second = editor.saveDocument(documentId);
  await Promise.all([first, second]);
  expect(formal().content).toBe('原文');
  expect(editor.activeTab?.dirty).toBe(false);
  expect(draftState().draft).toBeNull();
  const revisions = value(author.executeAuthor({ method: 'listRevisions', input: { workId, documentId } }));
  expect(revisions).toHaveLength(3);
});

it.each([false, true])('保存失败后继续更新恢复草稿，一次重试保存最新输入（已落库：%s）', async committed => {
  interceptor = async (method, input) => {
    if (method !== 'saveDocument') return;
    interceptor = undefined;
    if (committed) value(await author.execute({ method, input: structuredClone(input) }));
    throw new Error('保存连接断开');
  };
  editContent('甲');
  expect(await editor.saveDocument(documentId)).toBe(false);
  editContent('甲乙');
  await editor.persistRecovery(documentId);
  expect(draftState().draft).toMatchObject({ content: '甲乙', expectedRevisionId: formal().revisionId });
  expect(formal().content).toBe(committed ? '甲' : '原文');
  expect(await editor.saveDocument(documentId)).toBe(true);
  expect(formal().content).toBe('甲乙');
  expect(draftState().draft).toBeNull();
  const revisions = value(author.executeAuthor({ method: 'listRevisions', input: { workId, documentId } }));
  expect(revisions).toHaveLength(committed ? 3 : 2);
});

it('关闭自动保存后，已排队的自动保存定时器不再提交正式稿，恢复草稿照常落盘', async () => {
  vi.useFakeTimers();
  await editor.setAutoSave(true);

  editContent('切回手动后的输入');
  // 在 1200ms 自动保存到期前关闭开关。
  await vi.advanceTimersByTimeAsync(200);
  await editor.setAutoSave(false);

  await vi.advanceTimersByTimeAsync(writingTiming.autoSaveDelayMs + writingTiming.recoveryDelayMs);
  await flushPromises();

  expect(formal().content).toBe('原文');
  expect(draftState().draft?.content).toBe('切回手动后的输入');
  expect(editor.activeTab?.dirty).toBe(true);
});

it('发送引用时只保存确认时的内容，后续输入保留且不改变原来的选区', async () => {
  const gate = createDeferred();
  interceptor = method => {
    if (method === 'saveDocument') return gate.promise;
  };
  editContent('他推开了门');
  const buffer = editor.getBuffer(documentId)!;
  buffer.update(buffer.state.update({ selection: { anchor: 0, head: 2 } }).state);
  const preparing = useEditorContext().prepare(null);
  await flushPromises();
  expect(editor.unsavedPrompt?.titles).toEqual(['序章']);
  editor.resolveUnsaved('save');
  await flushPromises();
  editContent('他推开了门，屋内空无一人');
  buffer.update(buffer.state.update({ selection: { anchor: 6, head: 8 } }).state);
  gate.resolve();
  expect(await preparing).toMatchObject({ ok: true, context: { entryId: documentId, selection: '他推' } });
  expect(formal().content).toBe('他推开了门');
  expect(editor.activeTab?.dirty).toBe(true);
  expect(buffer.content).toBe('他推开了门，屋内空无一人');
});

it('撤回到正式稿后立即关页，重开时没有旧草稿', async () => {
  vi.useFakeTimers();
  editContent('撤销前的内容');
  await editor.persistRecovery(documentId);
  editContent('原文');
  expect(editor.activeTab?.dirty).toBe(false);
  await editor.closeTab(documentId);
  await editor.openDocument(documentId);
  expect(editor.activeTab?.recovery).toBeNull();
  expect(draftState().draft).toBeNull();
});

it('过期草稿清理失败时通知作者并允许关闭，重开后保留尚未处理的恢复提示', async () => {
  vi.useFakeTimers();
  editContent('撤销前的内容');
  await editor.persistRecovery(documentId);
  editContent('原文');
  interceptor = method => {
    if (method === 'discardDraft') throw new Error('本机库只读');
  };
  await editor.closeTab(documentId);
  expect(editor.tabs).toHaveLength(0);
  expect(useNotificationStore().items.at(-1)?.description).toContain('本机库只读');
  interceptor = undefined;
  await editor.openDocument(documentId);
  expect(editor.activeTab?.recovery?.content).toBe('撤销前的内容');
  await editor.closeTab(documentId);
  expect(draftState().draft?.content).toBe('撤销前的内容');
});

it('关闭文稿清理定时器后，不会再为已关闭文稿触发延迟写入', async () => {
  vi.useFakeTimers();
  await editor.setAutoSave(true);

  editContent('待丢弃的修改');
  const closing = editor.closeTab(documentId);
  await flushPromises();
  editor.resolveUnsaved('discard');
  await closing;

  recordedRequests.length = 0;
  await vi.advanceTimersByTimeAsync(writingTiming.autoSaveDelayMs + writingTiming.recoveryDelayMs);
  await flushPromises();

  expect(recordedRequests).not.toContain('writeDraft');
  expect(recordedRequests).not.toContain('saveDocument');
});

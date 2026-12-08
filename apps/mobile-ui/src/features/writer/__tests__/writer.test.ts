import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';

import type { Document, Entry, RecoveryDraft, SaveDocumentInput } from '@chaptale/creation/contracts';

import { useWorksStore } from '@/features/works';
import { disposeBackForTest, disposeKeyboardForTest, setHostForTest, setKeyboardStateForTest } from '@/platform';
import { createFakeHost, createSampleEntry, createSampleWork } from '@/test-utils/mock-host.ts';

import { flattenEntries, useWriterStore, WriterView } from '../index.ts';

describe('writer 模块核心行为', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    setHostForTest(null);
    disposeKeyboardForTest();
    disposeBackForTest();
  });

  it('保存期间继续输入时，回执只确认冻结快照且保留未保存状态', async () => {
    const work = createSampleWork();
    const entry = createSampleEntry();
    const doc: Document = { ...entry, kind: 'document', format: 'markdown', content: '初始内容', attributes: null };

    let resolveSave!: (value: { ok: true; value: Entry }) => void;
    const savedPromise = new Promise<{ ok: true; value: Entry }>(resolve => {
      resolveSave = resolve;
    });
    const captured: { draftId: string; saveInput: SaveDocumentInput | null } = {
      draftId: '',
      saveInput: null
    };

    const host = createFakeHost({
      onCreation(method, input) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listEntries') return { ok: true, value: [entry] };
        if (method === 'readDocument') return { ok: true, value: doc };
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        if (method === 'writeDraft') {
          const payload = input as { draftId: string };
          captured.draftId = payload.draftId;
          return { ok: true, value: { version: payload.draftId, draft: null } };
        }
        if (method === 'saveDocument') {
          captured.saveInput = input as SaveDocumentInput;
          return savedPromise;
        }
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const writer = useWriterStore();
    await works.init();
    await writer.init();

    writer.updateContent('第一版修改');
    const saveTask = writer.save();
    await Promise.resolve();
    await Promise.resolve();

    // 保存请求在途期间作者继续输入。
    writer.updateContent('第一版修改，再加上保存期间的新句子');

    resolveSave({
      ok: true,
      value: { ...entry, revisionId: 'rev-2', wordCount: 5 }
    });
    const fullyClean = await saveTask;

    expect(fullyClean).toBe(false);
    expect(captured.saveInput?.commandId).toBe(captured.draftId);
    expect(captured.saveInput?.content).toBe('第一版修改');
    expect(writer.savedContent).toBe('第一版修改');
    expect(writer.content).toBe('第一版修改，再加上保存期间的新句子');
    expect(writer.dirty).toBe(true);

    writer.dispose();
    works.dispose();
  });

  it('打开文档发现恢复草稿时，支持恢复或放弃', async () => {
    const work = createSampleWork();
    const entry = createSampleEntry();
    const doc: Document = { ...entry, kind: 'document', format: 'markdown', content: '正式正文', attributes: null };
    const draft: RecoveryDraft = {
      id: 'draft-1',
      workId: work.id,
      documentId: entry.id,
      expectedRevisionId: 'rev-1',
      title: '第一章（草稿）',
      format: 'markdown',
      content: '上次未保存的文字',
      updatedAt: 1_700_000_001_000
    };

    const host = createFakeHost({
      onCreation(method) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listEntries') return { ok: true, value: [entry] };
        if (method === 'readDocument') return { ok: true, value: doc };
        if (method === 'readDraftState') return { ok: true, value: { version: 'draft-1', draft } };
        if (method === 'discardDraft') return { ok: true, value: { version: null, draft: null } };
        if (method === 'writeDraft') return { ok: true, value: { version: 'draft-2', draft: null } };
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const writer = useWriterStore();
    await works.init();
    await writer.init();

    expect(writer.recoveryDraft?.content).toBe('上次未保存的文字');
    writer.restoreRecoveryDraft();
    expect(writer.recoveryDraft).toBeNull();
    expect(writer.content).toBe('上次未保存的文字');
    expect(writer.title).toBe('第一章（草稿）');
    expect(writer.dirty).toBe(true);

    // 重新打开并测试放弃草稿
    await writer.openEntry(entry);
    expect(writer.recoveryDraft).not.toBeNull();
    await writer.discardRecoveryDraft();
    expect(writer.recoveryDraft).toBeNull();
    expect(host.creationCalls.some(c => c.method === 'discardDraft')).toBe(true);

    writer.dispose();
    works.dispose();
  });

  it('快速切换章节时，后返回的旧请求不会覆盖当前章节', async () => {
    const work = createSampleWork();
    const first = createSampleEntry({ id: 'entry-1', title: '第一章', position: 0 });
    const second = createSampleEntry({ id: 'entry-2', title: '第二章', position: 1 });

    let resolveFirst!: (val: { ok: true; value: Document }) => void;
    const firstPromise = new Promise<{ ok: true; value: Document }>(resolve => {
      resolveFirst = resolve;
    });

    const host = createFakeHost({
      onCreation(method, input) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listEntries') return { ok: true, value: [first, second] };
        if (method === 'readDocument') {
          const { documentId } = input as { documentId: string };
          if (documentId === 'entry-1') return firstPromise;
          return {
            ok: true,
            value: { ...second, kind: 'document', format: 'markdown', content: '第二章内容', attributes: null }
          };
        }
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const writer = useWriterStore();
    await works.init();

    const p1 = writer.openEntry(first);
    const p2 = writer.openEntry(second);
    await p2;

    resolveFirst({
      ok: true,
      value: { ...first, kind: 'document', format: 'markdown', content: '迟到的第一章', attributes: null }
    });
    await p1;

    expect(writer.activeDocument?.id).toBe('entry-2');
    expect(writer.content).toBe('第二章内容');

    writer.dispose();
    works.dispose();
  });

  it('按父子层级展平目录并支持折叠卷目录', () => {
    const volume = createSampleEntry({ id: 'dir-1', kind: 'directory', format: null, title: '第一卷', position: 0 });
    const ch1 = createSampleEntry({ id: 'doc-1', parentId: 'dir-1', title: '第一章', position: 0 });
    const ch2 = createSampleEntry({ id: 'doc-2', parentId: 'dir-1', title: '第二章', position: 1 });
    const epilogue = createSampleEntry({ id: 'doc-3', parentId: null, title: '后记', position: 1 });

    const expanded = flattenEntries([epilogue, ch2, volume, ch1], 'manuscript');
    expect(expanded.map(i => `${i.depth}:${i.entry.id}`)).toEqual(['0:dir-1', '1:doc-1', '1:doc-2', '0:doc-3']);

    const collapsed = flattenEntries([epilogue, ch2, volume, ch1], 'manuscript', new Set(['dir-1']));
    expect(collapsed.map(i => i.entry.id)).toEqual(['dir-1', 'doc-3']);
  });

  it('快捷标点条仅在软键盘打开且编辑器聚焦时显示，并正确将光标置于引号内', async () => {
    const work = createSampleWork();
    const entry = createSampleEntry();
    const doc: Document = { ...entry, kind: 'document', format: 'markdown', content: '他说', attributes: null };

    const host = createFakeHost({
      onCreation(method) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listEntries') return { ok: true, value: [entry] };
        if (method === 'readDocument') return { ok: true, value: doc };
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        if (method === 'writeDraft') return { ok: true, value: { version: 'd1', draft: null } };
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const writer = useWriterStore();
    await works.init();
    await writer.init();

    const wrapper = mount(WriterView, {
      props: { agentRunning: false, pendingReviewCount: 0 }
    });
    await nextTick();

    // 默认都不满足 -> 不显示
    expect(wrapper.find('[aria-label="快捷标点"]').exists()).toBe(false);

    // 仅键盘打开 -> 不显示
    setKeyboardStateForTest(true, 300);
    await nextTick();
    expect(wrapper.find('[aria-label="快捷标点"]').exists()).toBe(false);

    // 仅聚焦但键盘关闭 -> 不显示
    setKeyboardStateForTest(false, 0);
    const textarea = wrapper.find('textarea');
    await textarea.trigger('focus');
    await nextTick();
    expect(wrapper.find('[aria-label="快捷标点"]').exists()).toBe(false);

    // 两者同时满足 -> 显示
    setKeyboardStateForTest(true, 300);
    await nextTick();
    const toolbar = wrapper.find('[aria-label="快捷标点"]');
    expect(toolbar.exists()).toBe(true);

    const domEl = textarea.element as HTMLTextAreaElement;
    domEl.setSelectionRange(2, 2);
    const quoteBtn = toolbar.findAll('button').find(btn => btn.text() === '「」')!;
    await quoteBtn.trigger('click');
    await nextTick();

    expect(writer.content).toBe('他说「」');
    expect(domEl.selectionStart).toBe(3);

    wrapper.unmount();
    writer.dispose();
    works.dispose();
  });
});

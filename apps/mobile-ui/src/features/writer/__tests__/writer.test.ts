import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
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

  async function startCreation(text = '刚输入的正文', save?: () => Promise<{ ok: true; value: Entry }>) {
    const work = createSampleWork();
    const entry = createSampleEntry();
    const next = createSampleWork({ id: 'work-2', title: '新剧本', kind: 'script' });
    let createdWork = false;
    let createdEntry: Entry | undefined;
    const host = createFakeHost({
      onCreation(method, input) {
        if (method === 'listWorks') return { ok: true, value: createdWork ? [work, next] : [work] };
        if (method === 'listEntries')
          return {
            ok: true,
            value:
              (input as { workId: string }).workId === next.id ? [] : createdEntry ? [entry, createdEntry] : [entry]
          };
        if (method === 'readDocument') {
          const first = (input as { documentId: string }).documentId === entry.id;
          return {
            ok: true,
            value: {
              ...(first ? entry : createdEntry!),
              kind: 'document',
              format: 'markdown',
              content: first ? '原文' : '',
              attributes: null
            }
          };
        }
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        if (method === 'writeDraft') return { ok: true, value: { version: 'd1', draft: null } };
        if (method === 'saveDocument') return save ? save() : { ok: true, value: entry };
        if (method === 'createEntry') {
          const { section, title } = input as { section: Entry['section']; title: string };
          createdEntry = createSampleEntry({ id: 'entry-2', title, section });
          return { ok: true, value: createdEntry };
        }
        if (method === 'createWork') {
          createdWork = true;
          return { ok: true, value: next };
        }
        throw new Error(`unexpected ${method}`);
      }
    });
    setHostForTest(host.clients);
    const works = useWorksStore();
    const writer = useWriterStore();
    await works.init();
    await writer.init();
    const page = mount(WriterView, {
      props: { agentRunning: false, pendingReviewCount: 0 },
      global: { stubs: { teleport: true } }
    });
    onTestFinished(() => {
      page.unmount();
      writer.dispose();
      works.dispose();
    });
    const click = (label: string) =>
      page
        .findAll('button')
        .find(button => button.text() === label)!
        .trigger('click');
    const writes = () =>
      host.creationCalls.filter(call => ['saveDocument', 'createEntry', 'createWork'].includes(call.method));
    await page.get('textarea').setValue(text);
    await page.get('[aria-label="打开目录"]').trigger('click');
    return { page, writer, works, entry, work, click, writes };
  }

  it('正文没有修改时直接创建并打开章节', async () => {
    const { page, writer, writes } = await startCreation('原文');
    await page.get('[aria-label="新建章节"]').trigger('click');
    await page.get('[placeholder="输入章节名称"]').setValue('第二章');
    await page.get('form').trigger('submit');
    await flushPromises();
    expect(page.text()).not.toContain('当前文稿有未保存修改');
    expect(writes()).toMatchObject([{ method: 'createEntry', input: { title: '第二章', section: 'manuscript' } }]);
    expect(writer.activeDocument?.title).toBe('第二章');
  });

  it.each(['继续编辑', '保存并新建', '放弃修改并新建'])('刚输入正文就新建资料：%s', async choice => {
    const { page, writer, entry, work, click, writes } = await startCreation();
    await click('资料');
    await page.get('[aria-label="新建资料"]').trigger('click');
    await page.get('[placeholder="输入资料名称"]').setValue('人物');
    await page.get('form').trigger('submit');
    await flushPromises();
    expect(writes()).toEqual([]);
    expect(page.text()).toContain('当前文稿有未保存修改');
    await click(choice);
    await flushPromises();
    if (choice === '继续编辑') {
      expect(writes()).toEqual([]);
      expect(writer.activeDocument?.id).toBe(entry.id);
      expect(writer.content).toBe('刚输入的正文');
      expect(writer.dirty).toBe(true);
    } else {
      const created = { method: 'createEntry', input: { title: '人物', section: 'resource', workId: work.id } };
      expect(writes()).toMatchObject(
        choice === '保存并新建' ? [{ method: 'saveDocument', input: { content: '刚输入的正文' } }, created] : [created]
      );
      expect(writer.activeDocument).toMatchObject({ title: '人物', section: 'resource' });
    }
  });

  it('新建作品前可取消，确认保存后才创建并切换到所选的剧本', async () => {
    const { page, works, work, writer, click, writes } = await startCreation();
    await click(work.title);
    await click('剧本');
    await page.get('[placeholder="输入作品名称"]').setValue('新剧本');
    await page.get('form').trigger('submit');
    await flushPromises();
    expect(writes()).toEqual([]);
    await click('继续编辑');
    expect(works.activeWorkId).toBe(work.id);
    expect(writer.content).toBe('刚输入的正文');
    await page.get('[aria-label="打开目录"]').trigger('click');
    await click(work.title);
    await page.get('[placeholder="输入作品名称"]').setValue('新剧本');
    await page.get('form').trigger('submit');
    await click('保存并新建');
    await flushPromises();
    expect(writes()).toMatchObject([
      { method: 'saveDocument', input: { content: '刚输入的正文' } },
      { method: 'createWork', input: { kind: 'script', title: '新剧本' } }
    ]);
    expect(works.activeWorkId).toBe('work-2');
  });

  it.each(['保存失败', '保存期间继续输入'])('新建章节时%s，不创建也不离开当前文稿', async reason => {
    let complete!: () => void;
    const waiting = new Promise<void>(resolve => {
      complete = resolve;
    });
    const { page, writer, entry, click, writes } = await startCreation('刚输入的正文', async () => {
      await waiting;
      if (reason === '保存失败') throw new Error('磁盘不可用');
      return { ok: true, value: entry };
    });
    await page.get('[aria-label="新建章节"]').trigger('click');
    await page.get('[placeholder="输入章节名称"]').setValue('第二章');
    await page.get('form').trigger('submit');
    await click('保存并新建');
    await flushPromises();
    if (reason === '保存期间继续输入') await page.get('textarea').setValue('后续输入');
    complete();
    await flushPromises();
    expect(writes()).toMatchObject([{ method: 'saveDocument', input: { content: '刚输入的正文' } }]);
    expect(writer.activeDocument?.id).toBe(entry.id);
    expect(writer.dirty).toBe(true);
    expect(writer.content).toBe(reason === '保存失败' ? '刚输入的正文' : '后续输入');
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

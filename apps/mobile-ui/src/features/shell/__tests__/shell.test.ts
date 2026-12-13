import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';

import type { Document } from '@chaptale/creation/contracts';

import { useWriterStore } from '@/features/writer';
import { disposeBackForTest, disposeKeyboardForTest, setHostForTest, triggerBackForTest } from '@/platform';
import { createBaseHostState, createFakeHost, createSampleEntry, createSampleWork } from '@/test-utils/mock-host.ts';

import { MobileShell, useShellStore } from '../index.ts';

describe('shell 导航与常驻写作主页', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    setHostForTest(null);
    disposeKeyboardForTest();
    disposeBackForTest();
  });

  it('打开和关闭 AI 对话与设置覆盖层不会卸载写作页，物理返回按后进先出逐层回退', async () => {
    const work = createSampleWork();
    const entry = createSampleEntry();
    const doc: Document = { ...entry, kind: 'document', format: 'markdown', content: '原文', attributes: null };

    const host = createFakeHost({
      onCreation(method) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listEntries') return { ok: true, value: [entry] };
        if (method === 'readDocument') return { ok: true, value: doc };
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        if (method === 'writeDraft') return { ok: true, value: { version: 'd1', draft: null } };
        if (method === 'listReviewItems') return { ok: true, value: [] };
        throw new Error(`unexpected ${method}`);
      },
      onAgent(method) {
        if (method === 'state') return createBaseHostState();
        if (method === 'history' || method === 'listSessionCleanup') return [];
        if (method === 'providers') return [];
        if (method === 'approve') return undefined;
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);

    const wrapper = mount(MobileShell, { attachTo: document.body });
    // 等待异步 boot 完成
    await new Promise(resolve => setTimeout(resolve, 20));
    await nextTick();

    const shell = useShellStore();
    const writer = useWriterStore();

    expect(shell.status).toBe('ready');
    expect(shell.overlay).toBe('none');

    // 在写作页输入未保存内容
    writer.updateContent('原文加上未保存灵感');
    await nextTick();
    const textareaBefore = wrapper.find('.doc-textarea').element;

    // 切到 Chat，再从 Chat 进 Settings（供应商子页）
    shell.openChat();
    await nextTick();
    expect(shell.overlay).toBe('chat');

    // 对话页也能新建作品。返回键应先取消写作页的未保存确认，不创建作品或关闭对话。
    await wrapper.get('[aria-label="历史对话"]').trigger('click');
    document.querySelector<HTMLButtonElement>('[aria-label="历史对话"] .scope-btn')!.click();
    await nextTick();
    const title = document.querySelector<HTMLInputElement>('[placeholder="输入作品名称"]')!;
    title.value = '另一本书';
    title.dispatchEvent(new Event('input'));
    await nextTick();
    title.form!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flushPromises();
    expect(document.body.textContent).toContain('保存并新建');
    expect(triggerBackForTest()).toBe(true);
    await nextTick();
    expect(document.body.textContent).not.toContain('保存并新建');
    expect(shell.overlay).toBe('chat');
    expect(host.creationCalls.some(call => call.method === 'createWork')).toBe(false);
    expect(writer.content).toBe('原文加上未保存灵感');

    shell.openSettings('chat', 'providers');
    await nextTick();
    expect(shell.overlay).toBe('settings');

    // 第一次返回：从供应商子页回退到设置首页
    expect(triggerBackForTest()).toBe(true);
    await nextTick();
    expect(shell.overlay).toBe('settings');

    // 第二次返回：从设置首页关闭，回到 Chat
    expect(triggerBackForTest()).toBe(true);
    await nextTick();
    expect(shell.overlay).toBe('chat');

    // 第三次返回：从 Chat 关闭，回到写作主页
    expect(triggerBackForTest()).toBe(true);
    await nextTick();
    expect(shell.overlay).toBe('none');

    // 验证写作页 DOM 实例从未卸载且未保存内容原封不动
    expect(wrapper.find('.doc-textarea').element).toBe(textareaBefore);
    expect(writer.content).toBe('原文加上未保存灵感');

    // 后台推送工具授权事件时，即使在写作页也全局弹出授权底部面板
    host.emitAgent({
      cursor: 2,
      kind: 'approval',
      approval: {
        id: 'apr-1',
        sessionId: 'handle-1',
        toolName: 'work_write',
        input: { title: '第一章' },
        cwd: '/work'
      }
    });
    await nextTick();
    expect(document.body.textContent).toContain('工具授权');
    expect(document.body.textContent).toContain('work_write');

    wrapper.unmount();
  });
});

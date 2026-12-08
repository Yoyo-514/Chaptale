import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';

import type { SessionView } from '@chaptale/agent-host/protocol';

import { useWorksStore } from '@/features/works';
import { disposeBackForTest, disposeKeyboardForTest, setHostForTest } from '@/platform';
import { createBaseHostState, createFakeHost, createSampleWork } from '@/test-utils/mock-host.ts';

import { applyHostEvent, ChatView, useAgentStore } from '../index.ts';

function createSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: 'handle-1',
    sessionId: 'sess-1',
    file: '/sessions/sess-1.jsonl',
    workId: 'work-1',
    model: { provider: 'openai', id: 'gpt-4.1' },
    running: false,
    compacting: false,
    instructions: [],
    mode: 'review',
    messages: [],
    ...overrides
  };
}

describe('agent 模块核心行为', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    setHostForTest(null);
    disposeKeyboardForTest();
    disposeBackForTest();
  });

  it('applyHostEvent 按游标去重、追加增量并在 toolResult 到来时清理 nestedTools', () => {
    const state = createBaseHostState({
      cursor: 5,
      sessions: [
        createSession({
          messages: [
            {
              role: 'assistant',
              text: '你好',
              thinking: '',
              tools: [
                {
                  id: 'call-1',
                  name: 'work_read',
                  input: {},
                  nestedTools: [{ id: 'n1', name: 'sub', status: 'running' }]
                }
              ]
            }
          ]
        })
      ]
    });

    // 旧游标忽略
    applyHostEvent(state, { cursor: 5, kind: 'delta', id: 'handle-1', index: 0, field: 'text', text: '旧' });
    expect(state.sessions[0].messages[0].text).toBe('你好');

    // 新游标生效
    applyHostEvent(state, { cursor: 6, kind: 'delta', id: 'handle-1', index: 0, field: 'text', text: '世界' });
    expect(state.sessions[0].messages[0].text).toBe('你好世界');

    // toolResult 清理父工具调用的 nestedTools
    applyHostEvent(state, {
      cursor: 7,
      kind: 'message',
      id: 'handle-1',
      index: 1,
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        text: 'ok',
        thinking: '',
        tools: []
      }
    });
    expect(state.sessions[0].messages[0].tools[0].nestedTools).toBeUndefined();
    expect(state.cursor).toBe(7);
  });

  it('只读历史会话禁用发送、不渲染 toolResult 气泡，并正确展示停止状态', async () => {
    const work = createSampleWork();
    const readonlySession = createSession({
      readonly: { reason: 'incomplete', message: '缺少指令记录，只能只读查看', lines: [] },
      messages: [
        { role: 'user', text: '帮我润色开头', thinking: '', tools: [] },
        { role: 'toolResult', toolCallId: 'c1', text: 'raw tool output', thinking: '', tools: [] },
        { role: 'assistant', text: '这是润色建议', thinking: '', tools: [], aborted: true }
      ]
    });

    const host = createFakeHost({
      onCreation(method) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listReviewItems') return { ok: true, value: [] };
        throw new Error(`unexpected ${method}`);
      },
      onAgent(method) {
        if (method === 'state') return createBaseHostState({ sessions: [readonlySession] });
        if (method === 'history') return [];
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const agent = useAgentStore();
    await works.init();
    await agent.init();

    const wrapper = mount(ChatView, { props: { canReturnWriter: true } });
    await nextTick();

    expect(wrapper.text()).toContain('缺少指令记录，只能只读查看');
    expect(wrapper.text()).toContain('已停止生成');
    expect(wrapper.text()).not.toContain('raw tool output');
    expect(wrapper.find('textarea').attributes('disabled')).toBeDefined();

    const sent = await agent.send('尝试发送');
    expect(sent).toBe(false);
    expect(host.agentCalls.some(c => c.method === 'prompt')).toBe(false);

    wrapper.unmount();
    agent.dispose();
    works.dispose();
  });

  it('在对话中切换到独立会话不会清空当前写作作品，删除历史会调用 deleteSessions', async () => {
    const work = createSampleWork();
    let historyItems = [
      { id: 'sess-1', file: '/s/1.jsonl', workId: work.id, title: '讨论大纲', modified: '2026-12-08T10:00:00Z' }
    ];

    const host = createFakeHost({
      onCreation(method) {
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'listReviewItems') return { ok: true, value: [] };
        throw new Error(`unexpected ${method}`);
      },
      onAgent(method, input) {
        if (method === 'state') return createBaseHostState();
        if (method === 'history') return historyItems;
        if (method === 'deleteSessions') {
          const ids = (input as { sessionIds: string[] }).sessionIds;
          historyItems = historyItems.filter(item => !ids.includes(item.id));
          return { files: ['/s/1.jsonl'] };
        }
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);
    const works = useWorksStore();
    const agent = useAgentStore();
    await works.init();
    await agent.init();

    // 切独立会话不能破坏 worksStore.activeWorkId
    agent.selectChatWork(null);
    expect(agent.chatWorkId).toBeNull();
    expect(works.activeWorkId).toBe(work.id);

    // 切回作品后删除历史
    agent.selectChatWork(work.id);
    const deleted = await agent.deleteHistory(historyItems[0]);
    expect(deleted).toBe(true);
    expect(agent.history).toEqual([]);
    expect(host.agentCalls.some(c => c.method === 'deleteSessions')).toBe(true);

    agent.dispose();
    works.dispose();
  });
});

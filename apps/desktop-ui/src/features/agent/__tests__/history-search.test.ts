import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ChatMessage, HistorySearchSession, SessionView } from '@chaptale/agent-host/protocol';

import SessionHistory from '../components/SessionHistory.vue';
import { hitInSelection, messageHits, useHistorySearchStore } from '../history-search';
import { useAgentStore } from '../store';
import { mountMessageList } from './mount-message-list';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void };

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

let pinia: Pinia;
let wrapper: VueWrapper | undefined;
const originalCssDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
const originalHighlight = Reflect.get(globalThis, 'Highlight');

beforeEach(() => {
  pinia = createPinia();
  setActivePinia(pinia);
  // happy-dom 未实现 CSS Custom Highlight API，保留原 CSS 方法并补齐 highlights 容器。
  const baseCss = globalThis.CSS;
  Reflect.set(globalThis, 'Highlight', Set);
  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    value: Object.assign(Object.create(baseCss), { highlights: new Map() })
  });
});

afterEach(() => {
  vi.useRealTimers();
  wrapper?.unmount();
  wrapper = undefined;
  disposePinia(pinia);
  Reflect.deleteProperty(window, 'chaptaleDesktop');
  if (originalHighlight === undefined) Reflect.deleteProperty(globalThis, 'Highlight');
  else Reflect.set(globalThis, 'Highlight', originalHighlight);
  if (originalCssDescriptor) Object.defineProperty(globalThis, 'CSS', originalCssDescriptor);
});

function userMessage(text: string, selection?: string): ChatMessage {
  return {
    entryId: 'u-1',
    role: 'user',
    text,
    thinking: '',
    tools: [],
    editorContext: {
      workId: 'work-1',
      entryId: 'doc-1',
      title: '序章',
      section: 'manuscript',
      ...(selection !== undefined && { selection })
    }
  };
}

function sessionOf(messages: ChatMessage[]): SessionView {
  return {
    id: 'session-1',
    sessionId: 'session-1',
    file: 'history.jsonl',
    workId: 'work-1',
    running: false,
    compacting: false,
    instructions: [],
    mode: 'review',
    messages
  };
}

it('hitInSelection 区分纯正文、纯选区与跨正文选区命中，定位时跨两处也展开引用块', () => {
  const message = userMessage('检查灯光', '夜色里的码头');
  expect(hitInSelection(message, ['灯光'])).toBe(false);
  expect(hitInSelection(message, ['码头'])).toBe(true);
  expect(hitInSelection(message, ['灯光', '码头'])).toBe(true);

  wrapper = mountMessageList({
    props: {
      session: sessionOf([message]),
      approvals: [],
      outgoing: [],
      search: { terms: ['灯光'], hits: ['u-1'], target: { entryId: 'u-1' } }
    }
  });
  expect((wrapper.get('details.agent-editor-context').element as HTMLDetailsElement).open).toBe(false);
  wrapper.unmount();

  wrapper = mountMessageList({
    props: {
      session: sessionOf([message]),
      approvals: [],
      outgoing: [],
      search: { terms: ['灯光', '码头'], hits: ['u-1'], target: { entryId: 'u-1' } }
    }
  });
  expect((wrapper.get('details.agent-editor-context').element as HTMLDetailsElement).open).toBe(true);
  expect(wrapper.get('.agent-editor-context-detail').text()).toContain('夜色里的码头');
});

it('换词防抖期间、迟到旧响应及新请求失败时，都不显示或保留旧查询的命中消息', async () => {
  vi.useFakeTimers();
  const pendingByQuery = new Map<string, Deferred<HistorySearchSession[]>>();
  const historyItems = [
    {
      id: 'session-dock',
      file: '/sessions/dock.jsonl',
      workId: null,
      title: '旧会话',
      modified: '2026-12-01T10:00:00.000Z'
    }
  ];
  Object.defineProperty(window, 'chaptaleDesktop', {
    configurable: true,
    value: {
      creation: {
        request: vi.fn((method: string) => {
          if (method === 'readSessionState') return Promise.resolve({ ok: true, value: { active: {}, ownership: {} } });
          return Promise.resolve({ ok: true, value: undefined });
        }),
        subscribe: () => () => {},
        onDisconnected: () => () => {}
      },
      agentHost: {
        request: vi.fn((method: string, input: { query?: string }) => {
          if (method === 'history') return Promise.resolve(historyItems);
          if (method === 'searchHistory') {
            const deferred = createDeferred<HistorySearchSession[]>();
            pendingByQuery.set(input.query!, deferred);
            return deferred.promise;
          }
          return Promise.resolve(undefined);
        })
      }
    }
  });

  const agent = useAgentStore();
  agent.history = historyItems;
  wrapper = mount(SessionHistory, {
    global: {
      plugins: [pinia],
      stubs: {
        AppScrollArea: { template: '<div><slot /></div>' },
        AppContextMenu: { template: '<div><slot /></div>' },
        AppTooltip: { template: '<slot />' }
      }
    }
  });
  const search = useHistorySearchStore();

  // 1. 先搜“码头”，拿到旧命中。
  search.query = '码头';
  await flushPromises();
  await vi.advanceTimersByTimeAsync(250);
  pendingByQuery.get('码头')!.resolve([
    {
      file: '/sessions/dock.jsonl',
      count: 1,
      hits: [{ entryId: 'e-1', role: 'user', snippet: '码头起雾了', inSelection: false }]
    }
  ]);
  await flushPromises();
  expect(wrapper.findAll('.session-hit')).toHaveLength(1);

  // 2. 改搜“星光”并立刻切到“月球”：防抖期间旧结果立即消失，迟到的中间请求也不回填。
  search.query = '星光';
  await flushPromises();
  expect(search.result).toBeUndefined();
  expect(wrapper.findAll('.session-hit')).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(250);
  search.query = '月球';
  await flushPromises();
  pendingByQuery.get('星光')!.resolve([
    {
      file: '/sessions/dock.jsonl',
      count: 1,
      hits: [{ entryId: 'e-2', role: 'user', snippet: '星光闪烁', inSelection: false }]
    }
  ]);
  await flushPromises();
  expect(search.result).toBeUndefined();
  expect(wrapper.findAll('.session-hit')).toHaveLength(0);

  // 3. “月球”请求失败：只显示错误提示，不残留旧词的可点击命中。
  await vi.advanceTimersByTimeAsync(250);
  pendingByQuery.get('月球')!.reject(new Error('索引读取失败'));
  await flushPromises();
  expect(wrapper.get('.session-search-summary').text()).toContain('索引读取失败');
  expect(wrapper.findAll('.session-hit')).toHaveLength(0);

  // 4. 切换范围时同样立即清除错误和上一代结果。
  search.filter = 'independent';
  await flushPromises();
  expect(search.error).toBe('');
  expect(search.result).toBeUndefined();
});

it('历史搜索覆盖引用条目名与附件名，命中元信息时不误判为选区命中并展示徽标', async () => {
  const msg: ChatMessage = {
    entryId: 'u-meta',
    role: 'user',
    text: '请核对时间线',
    thinking: '',
    tools: [],
    editorContext: {
      workId: 'work-1',
      entryId: 'doc-1',
      title: '序章',
      section: 'manuscript',
      selection: '暴雨夜渡口'
    },
    references: [{ workId: 'work-1', entryId: 'doc-9', title: '长安舆图考', section: 'resource', kind: 'document' }],
    attachments: [{ id: 'att-1', name: '宫城草图.png', mimeType: 'image/png', size: 1024, kind: 'image' }]
  };
  expect(messageHits([msg], ['舆图考'])).toEqual(['u-meta']);
  expect(messageHits([msg], ['宫城草图'])).toEqual(['u-meta']);
  expect(messageHits([msg], ['时间线', '宫城草图'])).toEqual(['u-meta']);
  expect(hitInSelection(msg, ['舆图考'])).toBe(false);
  expect(hitInSelection(msg, ['宫城草图'])).toBe(false);
  expect(hitInSelection(msg, ['宫城草图', '渡口'])).toBe(true);

  vi.useFakeTimers();
  const historyItems = [
    {
      id: 'session-meta',
      file: '/sessions/meta.jsonl',
      workId: 'work-1',
      title: '核对舆图',
      modified: '2026-12-01T10:00:00.000Z'
    }
  ];
  Object.defineProperty(window, 'chaptaleDesktop', {
    configurable: true,
    value: {
      creation: {
        request: vi.fn(() => Promise.resolve({ ok: true, value: undefined })),
        subscribe: () => () => {},
        onDisconnected: () => () => {}
      },
      agentHost: {
        request: vi.fn((method: string) => {
          if (method === 'history') return Promise.resolve(historyItems);
          if (method === 'searchHistory') {
            return Promise.resolve([
              {
                file: '/sessions/meta.jsonl',
                count: 1,
                hits: [{ entryId: 'u-meta', role: 'user', snippet: '宫城草图.png', inSelection: false, inMeta: true }]
              }
            ]);
          }
          return Promise.resolve([]);
        })
      }
    }
  });
  const agent = useAgentStore();
  agent.history = historyItems;
  wrapper = mount(SessionHistory, {
    global: {
      plugins: [pinia],
      stubs: {
        AppScrollArea: { template: '<div><slot /></div>' },
        AppContextMenu: { template: '<div><slot /></div>' },
        AppTooltip: { template: '<slot />' }
      }
    }
  });
  const search = useHistorySearchStore();
  search.query = '宫城草图';
  await flushPromises();
  await vi.advanceTimersByTimeAsync(250);
  await flushPromises();
  expect(wrapper.get('.session-hit').text()).toContain('引用/附件');
  expect(wrapper.get('.session-hit').text()).toContain('宫城草图.png');
});

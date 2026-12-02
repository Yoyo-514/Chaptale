import { MessageChannel } from 'node:worker_threads';
import { afterEach, expect, it } from 'vitest';

import type { RpcRequest } from '@chaptale/contracts';

import { RpcConnection } from '../connection.ts';

type Commands = {
  create: { input: { title: string }; output: string };
  history: { input: undefined; output: string[] };
  prompt: { input: { id: string; text: string }; output: void };
  state: { input: undefined; output: void };
};
type Event = { kind: 'closed'; id: string; cursor: number };
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(close => close()));

function connection() {
  const { port1, port2 } = new MessageChannel();
  const client = new RpcConnection<Commands, Event>(request => port1.postMessage(request));
  port1.on('message', packet => client.receive(packet));
  cleanup.push(() => {
    client.disconnect(new Error('测试结束'));
    port1.close();
    port2.close();
  });
  return { client, server: port2 };
}

it('并发请求按 id 匹配，乱序回复互不串用，事件不消耗请求', async () => {
  const { client, server } = connection();
  const requests: RpcRequest<Commands>[] = [];
  const events: number[] = [];
  client.subscribe(event => events.push(event.cursor));
  server.on('message', (request: RpcRequest<Commands>) => {
    requests.push(request);
    if (requests.length === 2) {
      server.postMessage({ type: 'event', event: { kind: 'closed', id: 'old-session', cursor: 1 } });
      server.postMessage({ type: 'reply', reply: { id: requests[1].id, ok: true, value: [] } });
      server.postMessage({ type: 'reply', reply: { id: requests[0].id, ok: true, value: 'new-session' } });
    }
  });
  const created = client.request('create', { title: '新会话' });
  const history = client.request('history', undefined);
  expect(await history).toEqual([]);
  expect(await created).toBe('new-session');
  expect(events).toEqual([1]);
  expect(requests[0].id).not.toBe(requests[1].id);
});

it('断开时拒绝未完成请求，迟到回复不恢复请求，断开后不重发', async () => {
  const { client, server } = connection();
  const received: RpcRequest<Commands>[] = [];
  server.on('message', (request: RpcRequest<Commands>) => received.push(request));
  const pending = client.request('prompt', { id: 'session', text: '写一段' });
  const failure = expect(pending).rejects.toThrow('宿主退出');
  await new Promise<void>(resolve => server.once('message', () => resolve()));
  client.disconnect(new Error('宿主退出'));
  await failure;
  await expect(client.request('state', undefined)).rejects.toThrow('宿主退出');
  client.receive({ type: 'reply', reply: { id: received[0].id, ok: true, value: undefined } });
  expect(received).toHaveLength(1);
});

it('宿主业务错误按对应请求返回', async () => {
  const { client, server } = connection();
  server.on('message', (request: RpcRequest<Commands>) => {
    server.postMessage({ type: 'reply', reply: { id: request.id, ok: false, error: '该会话为只读历史' } });
  });
  await expect(client.request('prompt', { id: 'readonly', text: '继续' })).rejects.toThrow('该会话为只读历史');
});

it('异步发送失败时清理并拒绝对应请求，不影响后续正常请求', async () => {
  const sent: RpcRequest<Commands>[] = [];
  let failNext = true;
  const client = new RpcConnection<Commands, Event>(async request => {
    sent.push(request);
    if (failNext) {
      failNext = false;
      throw new Error('套接字发送失败');
    }
    queueMicrotask(() => {
      client.receive({ type: 'reply', reply: { id: request.id, ok: true, value: 'ok' } });
    });
  });

  await expect(client.request('create', { title: '失败请求' })).rejects.toThrow('套接字发送失败');
  // 迟到回复到达已失败的请求 ID 时被忽略。
  client.receive({ type: 'reply', reply: { id: sent[0]!.id, ok: true, value: 'late' } });
  await expect(client.request('create', { title: '正常请求' })).resolves.toBe('ok');
});

it('异步发送以非 Error 对象拒绝时转为 Error；同步发送抛错保持原行为', async () => {
  const asyncClient = new RpcConnection<Commands, Event>(() => Promise.reject({ message: 'Node 宿主的连接已断开' }));
  await expect(asyncClient.request('state', undefined)).rejects.toThrow('Node 宿主的连接已断开');

  const syncClient = new RpcConnection<Commands, Event>(() => {
    throw new Error('同步发送失败');
  });
  await expect(syncClient.request('state', undefined)).rejects.toThrow('同步发送失败');
});

it('发送失败触发整条连接断开时，两路在途请求均结束且无未处理拒绝', async () => {
  let rejectSend!: (error: Error) => void;
  let agent!: RpcConnection<Commands, Event>;
  let creation!: RpcConnection<Commands, Event>;
  const send = async () => {
    try {
      await new Promise<void>((_, reject) => {
        rejectSend = reject;
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      agent.disconnect(failure);
      creation.disconnect(failure);
      throw failure;
    }
  };
  agent = new RpcConnection<Commands, Event>(() => send());
  creation = new RpcConnection<Commands, Event>(() => send());

  const first = agent.request('state', undefined);
  const second = creation.request('history', undefined);
  rejectSend(new Error('Node 宿主的连接已断开'));
  await expect(first).rejects.toThrow('Node 宿主的连接已断开');
  await expect(second).rejects.toThrow('Node 宿主的连接已断开');
  await expect(agent.request('state', undefined)).rejects.toThrow('Node 宿主的连接已断开');
});

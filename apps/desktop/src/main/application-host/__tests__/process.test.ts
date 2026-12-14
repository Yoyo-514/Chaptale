import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

import type { ApplicationBootstrapOptions } from '@chaptale/app-host';

import { DesktopApplicationProcess, type DesktopHostPacket, type DesktopHostRequest } from '../process';

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly sent: DesktopHostRequest[] = [];

  onShutdown(): void {
    this.emit('message', { type: 'drained' } satisfies DesktopHostPacket);
  }

  postMessage(message: DesktopHostRequest): void {
    this.sent.push(message);
    if (message.type === 'shutdown') this.onShutdown();
    if (message.type === 'exit') this.emit('exit', 0);
  }
}

const dummyOptions = {} as ApplicationBootstrapOptions;

function createHost(child: FakeChild, trashItem?: (path: string) => Promise<void>) {
  return new DesktopApplicationProcess('host.js', async () => dummyOptions, {
    fork: (() => {
      queueMicrotask(() => child.emit('message', { type: 'ready' } satisfies DesktopHostPacket));
      return child;
    }) as never,
    trashItem
  });
}

it('首次解析启动参数期间关闭进程时，不再创建子进程且挂起请求明确失败', async () => {
  const resolving = Promise.withResolvers<ApplicationBootstrapOptions>();
  const fork = vi.fn();
  const host = new DesktopApplicationProcess('host.js', () => resolving.promise, {
    fork: fork as never
  });

  const pending = host.agent.request('history', undefined);
  await host.dispose();
  resolving.resolve(dummyOptions);

  await expect(pending).rejects.toThrow('应用宿主已关闭');
  expect(fork).not.toHaveBeenCalled();
});

it('关闭时接收最后一条作品回执，收到收尾通知后才允许业务进程退出', async () => {
  const child = new FakeChild();
  const shutdown = Promise.withResolvers<void>();
  child.onShutdown = shutdown.resolve;
  const host = createHost(child);
  const pending = host.creation.request('listWorks', {});
  await vi.waitFor(() => expect(child.sent).toHaveLength(1));
  const sent = child.sent[0]!;
  if (sent.type !== 'creation') throw new Error('预期发送作品请求');
  const closing = host.dispose();
  await shutdown.promise;
  await expect(host.creation.request('listWorks', {})).rejects.toThrow('应用宿主已关闭');
  const result = { ok: true, value: [] };
  child.emit('message', {
    type: 'creation',
    packet: { type: 'reply', reply: { id: sent.request.id, ok: true, value: result } }
  } satisfies DesktopHostPacket);
  expect(await pending).toEqual(result);
  expect(child.sent.at(-1)).toEqual({ type: 'shutdown' });
  child.emit('message', { type: 'drained' } satisfies DesktopHostPacket);
  expect(child.sent.at(-1)).toEqual({ type: 'exit' });
  await closing;
});

it('收尾时业务进程异常退出，拒绝在途请求，不再等待收尾通知', async () => {
  const child = new FakeChild();
  child.onShutdown = () => child.emit('exit', 1);
  const host = createHost(child);
  const pending = host.creation.request('listWorks', {});
  await vi.waitFor(() => expect(child.sent).toHaveLength(1));
  const closing = host.dispose();
  await expect(pending).rejects.toThrow('应用宿主已退出（1）');
  await closing;
  expect(child.sent.map(message => message.type)).toEqual(['creation', 'shutdown']);
});

it('会话清理失败保留删除回执，继续回收其他会话，查看残留不触发回收', async () => {
  const child = new FakeChild();
  const trashItem = vi.fn(async (_dir: string) => {}).mockRejectedValueOnce(new Error('附件占用'));
  const host = createHost(child, trashItem);
  async function reply(index: number, value: unknown) {
    await vi.waitFor(() => expect(child.sent).toHaveLength(index + 1));
    const sent = child.sent[index]!;
    if (sent.type !== 'agent') throw new Error('预期发送 agent 请求');
    child.emit('message', {
      type: 'agent',
      packet: { type: 'reply', reply: { id: sent.request.id, ok: true, value } }
    } satisfies DesktopHostPacket);
  }
  const [a, b] = ['C:/deleted-sessions/a', 'C:/deleted-sessions/b'] as const;
  const deleting = host.agent.request('deleteSessions', { sessionIds: ['a', 'b', 'c'] });
  const failures = [{ sessionId: 'c', title: '第三条', message: '无法移动' }];
  await reply(0, { files: [a, b], failures });
  expect(await deleting).toEqual({ files: [a, b], failures, cleanupFailures: [{ path: a, message: '附件占用' }] });
  const listing = host.agent.request('listSessionCleanup', undefined);
  await reply(1, [a]);
  expect(await listing).toEqual([a]);
  expect(trashItem.mock.calls).toEqual([[a], [b]]);
  const retry = host.agent.request('retrySessionCleanup', undefined);
  await reply(2, { files: [a] });
  expect(await retry).toEqual({ files: [a] });
  expect(trashItem.mock.calls).toEqual([[a], [b], [a]]);
  await host.dispose();
});

it('作品替换或清空已提交后，回收站单路径失败不抹掉成功回执且继续处理其余路径', async () => {
  const child = new FakeChild();
  const trashed: string[] = [];
  const trashItem = vi.fn(async (file: string) => {
    trashed.push(file);
    if (file === 'C:/works/old-1') throw new Error('目录正在被占用');
  });

  const host = createHost(child, trashItem);

  const work = { id: 'w1', title: '雨夜', kind: 'novel' as const, createdAt: 1, updatedAt: 2 };
  const request = host.agent.request('importWorkPackage', {
    commandId: 'cmd-1',
    path: 'C:/pkg/rain.chaptale',
    source: { workId: work.id, version: 'v1' },
    mode: 'overwrite'
  });
  await vi.waitFor(() => expect(child.sent).toHaveLength(1));
  const sent = child.sent[0]!;
  if (sent.type !== 'agent') throw new Error('预期发送 agent 请求');
  child.emit('message', {
    type: 'agent',
    packet: {
      type: 'reply',
      reply: { id: sent.request.id, ok: true, value: { work, files: ['C:/works/old-1', 'C:/works/old-2'] } }
    }
  } satisfies DesktopHostPacket);

  const result = await request;
  expect(result).toEqual({
    work,
    files: ['C:/works/old-1', 'C:/works/old-2'],
    cleanupFailures: [{ path: 'C:/works/old-1', message: '目录正在被占用' }]
  });
  expect(trashed).toEqual(['C:/works/old-1', 'C:/works/old-2']);
  await host.dispose();
});

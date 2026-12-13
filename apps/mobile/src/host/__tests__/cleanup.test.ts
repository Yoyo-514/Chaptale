import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ApplicationPacket, ApplicationRequest } from '@chaptale/app-host/protocol';

import { withMobileFileCleanup } from '../cleanup.ts';

describe('withMobileFileCleanup', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('删除会话成功后移除宿主返回的历史文件再转发回执', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chaptale-mobile-cleanup-'));
    dirs.push(dir);
    const deleted = join(dir, 's1.deleted');
    await mkdir(join(deleted, 'attachments', 's1'), { recursive: true });
    await writeFile(join(deleted, 'session.jsonl'), '{"type":"session"}\n', 'utf8');
    await writeFile(join(deleted, 'attachments', 's1', '笔记.txt'), '一并清理');
    const value = { files: [deleted], failures: [] };

    const sent: ApplicationPacket[] = [];
    let onRequest: ((request: ApplicationRequest) => void) | undefined;
    const wrapped = withMobileFileCleanup({
      send: packet => sent.push(packet),
      receive: listener => {
        onRequest = listener;
      }
    });
    wrapped.receive(() => {});

    onRequest!({
      type: 'agent',
      request: { id: 'req-1', command: { method: 'deleteSessions', input: { sessionIds: ['s1'] } } }
    });
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-1', ok: true, value } }
    });

    await expect.poll(() => sent.length).toBe(1);
    await expect(access(deleted)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-1', ok: true, value } }
    });
  });

  it('会话已删除时清理失败保留回执，手动重试只处理宿主返回的残留', async () => {
    const removed: string[] = [];
    const sent: ApplicationPacket[] = [];
    let onRequest: ((request: ApplicationRequest) => void) | undefined;
    const wrapped = withMobileFileCleanup(
      {
        send: packet => sent.push(packet),
        receive: listener => {
          onRequest = listener;
        }
      },
      async path => {
        removed.push(path);
        if (removed.length === 1) throw new Error('磁盘只读');
      }
    );
    wrapped.receive(() => {});

    onRequest!({
      type: 'agent',
      request: { id: 'req-2', command: { method: 'deleteSessions', input: { sessionIds: ['s2'] } } }
    });
    const value = { files: ['/tmp/a', '/tmp/b'], failures: [] };
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-2', ok: true, value } }
    });

    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: {
        type: 'reply',
        reply: {
          id: 'req-2',
          ok: true,
          value: { ...value, cleanupFailures: [{ path: '/tmp/a', message: '磁盘只读' }] }
        }
      }
    });
    expect(removed).toEqual(['/tmp/a', '/tmp/b']);
    onRequest!({
      type: 'agent',
      request: { id: 'retry', command: { method: 'retrySessionCleanup', input: undefined } }
    });
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'retry', ok: true, value: { files: ['/tmp/a'] } } }
    });
    await expect.poll(() => sent.length).toBe(2);
    expect(removed).toEqual(['/tmp/a', '/tmp/b', '/tmp/a']);
    expect(sent[1]).toMatchObject({ packet: { reply: { ok: true, value: { files: ['/tmp/a'] } } } });
  });

  it('作品包覆盖导入成功后递归清理旧目录并保留原回执', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chaptale-mobile-cleanup-'));
    dirs.push(dir);
    const snapshotDir = join(dir, 'old-snapshot');
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'work.sqlite'), 'stub', 'utf8');

    const sent: ApplicationPacket[] = [];
    let onRequest: ((request: ApplicationRequest) => void) | undefined;
    const wrapped = withMobileFileCleanup({
      send: packet => sent.push(packet),
      receive: listener => {
        onRequest = listener;
      }
    });
    wrapped.receive(() => {});

    const replyValue = {
      work: { id: 'w1', title: '长夜行', kind: 'novel', createdAt: 1, updatedAt: 2 },
      files: [snapshotDir]
    };

    onRequest!({
      type: 'agent',
      request: {
        id: 'req-3',
        command: {
          method: 'importWorkPackage',
          input: {
            commandId: 'cmd-1',
            path: '/tmp/a.chaptale',
            source: { workId: 'w1', version: 'v1' },
            mode: 'overwrite'
          }
        }
      }
    });
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-3', ok: true, value: replyValue } }
    });

    await expect.poll(() => sent.length).toBe(1);
    await expect(access(snapshotDir)).rejects.toThrow();
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-3', ok: true, value: replyValue } }
    });
  });

  it('作品包导入后清理旧目录失败时保留业务成功回执并附带 cleanupFailures', async () => {
    const sent: ApplicationPacket[] = [];
    let onRequest: ((request: ApplicationRequest) => void) | undefined;
    const wrapped = withMobileFileCleanup(
      {
        send: packet => sent.push(packet),
        receive: listener => {
          onRequest = listener;
        }
      },
      async () => {
        throw new Error('目录被占用');
      }
    );
    wrapped.receive(() => {});

    const replyValue = {
      work: { id: 'w1', title: '长夜行', kind: 'novel', createdAt: 1, updatedAt: 2 },
      files: ['/tmp/old-work']
    };

    onRequest!({
      type: 'agent',
      request: {
        id: 'req-4',
        command: {
          method: 'importWorkPackage',
          input: {
            commandId: 'cmd-2',
            path: '/tmp/a.chaptale',
            source: { workId: 'w1', version: 'v1' },
            mode: 'overwrite'
          }
        }
      }
    });
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-4', ok: true, value: replyValue } }
    });

    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: {
        type: 'reply',
        reply: {
          id: 'req-4',
          ok: true,
          value: {
            ...replyValue,
            cleanupFailures: [{ path: '/tmp/old-work', message: '目录被占用' }]
          }
        }
      }
    });
  });
});

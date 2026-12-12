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
    const sessionFile = join(dir, 'session.jsonl');
    await writeFile(sessionFile, '{"type":"session"}\n', 'utf8');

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
      packet: { type: 'reply', reply: { id: 'req-1', ok: true, value: { files: [sessionFile] } } }
    });

    await expect.poll(() => sent.length).toBe(1);
    await expect(access(sessionFile)).rejects.toThrow();
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-1', ok: true, value: { files: [sessionFile] } } }
    });
  });

  it('删除文件失败时向界面返回错误回执而不是假装成功', async () => {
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
        throw new Error('磁盘只读');
      }
    );
    wrapped.receive(() => {});

    onRequest!({
      type: 'agent',
      request: { id: 'req-2', command: { method: 'deleteSessions', input: { sessionIds: ['s2'] } } }
    });
    wrapped.send({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-2', ok: true, value: { files: ['/tmp/a.jsonl'] } } }
    });

    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toEqual({
      type: 'agent',
      packet: { type: 'reply', reply: { id: 'req-2', ok: false, error: '磁盘只读' } }
    });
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

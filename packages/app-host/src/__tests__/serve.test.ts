import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { serveApplication } from '../index.ts';
import type { ApplicationPacket, ApplicationRequest } from '../protocol.ts';

let root: string;
let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
  await rm(root, { recursive: true, force: true });
});

/** 内存里的收发两端；ready 之后才能请求。 */
async function start(configDir?: string) {
  root = await mkdtemp(join(tmpdir(), 'chaptale-app-host-'));
  const packets: ApplicationPacket[] = [];
  let request!: (data: ApplicationRequest) => void;
  const closed = serveApplication(
    {
      agent: {
        cwd: join(root, 'work'),
        agentDir: join(root, 'agent'),
        configDir: configDir ?? join(root, 'config'),
        sessionDir: join(root, 'sessions'),
        settingsFile: join(root, 'config', 'settings.json')
      },
      creationDir: join(root, 'creation')
    },
    { send: packet => void packets.push(packet), receive: listener => void (request = listener) }
  );
  const settled = closed.then(
    () => 'closed' as const,
    () => 'failed' as const
  );
  await expect.poll(() => packets.some(packet => packet.type === 'ready' || packet.type === 'failed')).toBe(true);
  if (packets.some(packet => packet.type === 'ready')) {
    stop = async () => {
      request({ type: 'shutdown' });
      await closed;
    };
  }
  const shutdown = async () => {
    const closing = stop!;
    stop = undefined;
    await closing();
  };
  return { packets, settled, shutdown, request: (data: ApplicationRequest) => request(data) };
}

function reply(packets: ApplicationPacket[], type: 'agent' | 'creation', id: string) {
  return packets.flatMap(packet =>
    packet.type === type && packet.packet.type === 'reply' && packet.packet.reply.id === id ? [packet.packet.reply] : []
  )[0];
}

test('就绪后按来源回复作品与 Agent 请求，作品事件经同一出口送出，Agent 失败带回错误文字', async () => {
  const { packets, request } = await start();
  expect(packets).toEqual([{ type: 'ready' }]);

  request({
    type: 'creation',
    request: {
      id: 'c1',
      command: { method: 'createWork', input: { commandId: randomUUID(), title: '长夜行', kind: 'novel' } }
    }
  });
  request({ type: 'agent', request: { id: 'a1', command: { method: 'listSkills', input: { workId: null } } } });
  request({
    type: 'agent',
    request: {
      id: 'a2',
      command: { method: 'assignSession', input: { sessionId: '不存在的会话', workId: '不存在的作品' } }
    }
  });
  await expect
    .poll(() => [reply(packets, 'creation', 'c1'), reply(packets, 'agent', 'a1'), reply(packets, 'agent', 'a2')])
    .not.toContain(undefined);

  expect(reply(packets, 'creation', 'c1')).toMatchObject({ ok: true, value: { ok: true, value: { title: '长夜行' } } });
  expect(reply(packets, 'agent', 'a1')).toMatchObject({ ok: true });
  expect(reply(packets, 'agent', 'a2')).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect(packets.some(packet => packet.type === 'creation' && packet.packet.type === 'event')).toBe(true);
});

test('shutdown 先等已接收的作品请求回复，再关闭并释放作品库文件', async () => {
  const { packets, request, settled, shutdown } = await start();
  const source = join(root, '导入');
  await mkdir(source);
  await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(source, `第${index}章.txt`), '正文\n')));

  request({
    type: 'creation',
    request: { id: 'c1', command: { method: 'prepareImport', input: { paths: [source] } } }
  });
  await shutdown();

  await expect(settled).resolves.toBe('closed');
  expect(reply(packets, 'creation', 'c1')).toMatchObject({ ok: true, value: { ok: true } });
  await rm(root, { recursive: true });
});

test('Agent 装配失败时送出 failed，并关闭已打开的作品库', async () => {
  const blocked = join(tmpdir(), `chaptale-app-host-blocked-${randomUUID()}`);
  await writeFile(blocked, '');
  try {
    const { packets, settled } = await start(join(blocked, 'config'));

    await expect(settled).resolves.toBe('failed');
    expect(packets).toEqual([{ type: 'failed', error: '应用宿主启动失败，请检查本机配置、作品库与目录权限' }]);
    await rm(root, { recursive: true });
  } finally {
    await rm(blocked, { force: true });
  }
});

test('库结构版本无法打开时，failed 带上具体原因', async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-app-host-'));
  const creationDir = join(root, 'creation');
  await mkdir(creationDir);
  const database = new Database(join(creationDir, 'library.sqlite'));
  database.pragma('user_version = 99');
  database.close();
  const packets: ApplicationPacket[] = [];

  await expect(
    serveApplication(
      {
        agent: {
          cwd: join(root, 'work'),
          agentDir: join(root, 'agent'),
          configDir: join(root, 'config'),
          sessionDir: join(root, 'sessions'),
          settingsFile: join(root, 'config', 'settings.json')
        },
        creationDir
      },
      { send: packet => void packets.push(packet), receive: () => {} }
    )
  ).rejects.toThrow();

  expect(packets).toEqual([{ type: 'failed', error: expect.stringMatching(/^应用宿主启动失败：.*99/) }]);
});

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

import type { StagedGeneratedImage } from '@chaptale/agent-host/protocol';
import type { Entry, ImageGenerationMetadata, Work } from '@chaptale/creation/contracts';

import { serveApplication } from '../index.ts';
import type { ApplicationPacket, ApplicationRequest } from '../protocol.ts';

const png1x1Base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png1x1Bytes = Buffer.from(png1x1Base64, 'base64');

let root: string;
let stop: (() => Promise<void>) | undefined;
let closeStub: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stop?.();
  stop = undefined;
  await closeStub?.();
  closeStub = undefined;
  if (root) await rm(root, { recursive: true, force: true });
});

async function startStubOpenAiServer() {
  let hits = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_770_000_000,
          data: [{ b64_json: png1x1Base64 }],
          usage: { input_tokens: 10, output_tokens: 80, total_tokens: 90 }
        })
      );
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  closeStub = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { url: `http://127.0.0.1:${address.port}/v1`, hits: () => hits };
}

async function startAppHost() {
  root = await mkdtemp(join(tmpdir(), 'chaptale-image-flow-'));
  const packets: ApplicationPacket[] = [];
  let sendReq!: (data: ApplicationRequest) => void;
  const closed = serveApplication(
    {
      agent: {
        cwd: join(root, 'work'),
        agentDir: join(root, 'agent'),
        configDir: join(root, 'config'),
        sessionDir: join(root, 'sessions'),
        generatedDir: join(root, 'generated'),
        settingsFile: join(root, 'config', 'settings.json')
      },
      creationDir: join(root, 'creation')
    },
    { send: packet => void packets.push(packet), receive: listener => void (sendReq = listener) }
  );
  await expect.poll(() => packets.some(packet => packet.type === 'ready' || packet.type === 'failed')).toBe(true);
  expect(packets.some(packet => packet.type === 'ready')).toBe(true);
  stop = async () => {
    sendReq({ type: 'shutdown' });
    await closed;
  };

  let seq = 0;
  async function callAgent<T = unknown>(command: Extract<ApplicationRequest, { type: 'agent' }>['request']['command']) {
    const id = `a-${++seq}`;
    sendReq({ type: 'agent', request: { id, command } });
    await expect
      .poll(() =>
        packets.find(
          packet => packet.type === 'agent' && packet.packet.type === 'reply' && packet.packet.reply.id === id
        )
      )
      .toBeDefined();
    const packet = packets.find(
      item => item.type === 'agent' && item.packet.type === 'reply' && item.packet.reply.id === id
    ) as Extract<ApplicationPacket, { type: 'agent' }>;
    const reply = (packet.packet as Extract<typeof packet.packet, { type: 'reply' }>).reply;
    if (!reply.ok) throw new Error(reply.error);
    return reply.value as T;
  }

  async function callCreation<T = unknown>(
    command: Extract<ApplicationRequest, { type: 'creation' }>['request']['command']
  ) {
    const id = `c-${++seq}`;
    sendReq({ type: 'creation', request: { id, command } });
    await expect
      .poll(() =>
        packets.find(
          packet => packet.type === 'creation' && packet.packet.type === 'reply' && packet.packet.reply.id === id
        )
      )
      .toBeDefined();
    const packet = packets.find(
      item => item.type === 'creation' && item.packet.type === 'reply' && item.packet.reply.id === id
    ) as Extract<ApplicationPacket, { type: 'creation' }>;
    const reply = (packet.packet as Extract<typeof packet.packet, { type: 'reply' }>).reply;
    if (!reply.ok) throw new Error(reply.error);
    const result = reply.value as { ok: true; value: T } | { ok: false; error: { message: string } };
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }

  return { callAgent, callCreation };
}

test('手动生图 → 暂存区 → 原子归档至作品资料树并记录溯源（含作品参考图与本机脱敏），trashWork 保留暂存区，purgeWork 清理暂存区', async () => {
  const stub = await startStubOpenAiServer();
  const { callAgent, callCreation } = await startAppHost();

  const work = await callCreation<Work>({
    method: 'createWork',
    input: { commandId: randomUUID(), title: '星河绘卷', kind: 'novel' }
  });

  // 准备一张作品资料树里的参考图和一张本机临时参考图。
  const localRefA = join(root, '角色初稿.png');
  const localRefB = join(root, 'secret-local-ref.png');
  await writeFile(localRefA, png1x1Bytes);
  await writeFile(localRefB, png1x1Bytes);

  const addedReport = await callCreation<{ entries: Entry[] }>({
    method: 'addFiles',
    input: {
      commandId: randomUUID(),
      workId: work.id,
      parentId: null,
      paths: [localRefA]
    }
  });
  const refEntry = addedReport.entries[0]!;

  await callAgent({
    method: 'saveImageGenerationSettings',
    input: {
      allowAgent: false,
      defaultProfileId: 'openai-local',
      profiles: [
        {
          id: 'openai-local',
          name: '中转生图',
          api: 'openai-images',
          baseUrl: stub.url,
          model: 'gpt-image-1',
          apiKey: 'sk-flow-test'
        }
      ]
    }
  });

  // 手动生图：同时引用资料树条目与本机图片。
  const staged = await callAgent<StagedGeneratedImage[]>({
    method: 'generateImageManual',
    input: {
      requestId: 'manual-flow-1',
      workId: work.id,
      prompt: '白衣剑客立于山巅云海',
      aspectRatio: '3:4',
      size: '2K',
      references: [
        { kind: 'entry', entryId: refEntry.id },
        { kind: 'path', path: localRefB }
      ]
    }
  });
  expect(staged).toHaveLength(1);
  expect(stub.hits()).toBe(1);

  // 原子归档至作品资料树。
  const savedEntry = await callAgent<Entry>({
    method: 'saveGeneratedImage',
    input: {
      commandId: randomUUID(),
      workId: work.id,
      parentId: null,
      fileName: '山巅剑客',
      title: '山巅剑客概念图',
      source: { kind: 'staged', imageId: staged[0]!.id }
    }
  });
  expect(savedEntry.kind).toBe('file');
  expect(savedEntry.fileName).toBe('山巅剑客.png');
  expect(savedEntry.title).toBe('山巅剑客概念图');

  // 校验 work.sqlite 的 image_generations 溯源已写入且不含任何本机绝对路径。
  const provenance = await callCreation<ImageGenerationMetadata | null>({
    method: 'getImageGeneration',
    input: { workId: work.id, entryId: savedEntry.id }
  });
  expect(provenance).not.toBeNull();
  expect(provenance!.prompt).toBe('白衣剑客立于山巅云海');
  expect(provenance!.provider).toBe('openai-images');
  expect(provenance!.model).toBe('gpt-image-1');
  expect(provenance!.aspectRatio).toBe('3:4');
  expect(provenance!.size).toBe('2K');
  expect(provenance!.source).toBe('manual');
  expect(provenance!.references).toEqual([
    { kind: 'entry', entryId: refEntry.id, label: refEntry.title },
    { kind: 'local_file', label: 'secret-local-ref.png' }
  ]);
  expect(JSON.stringify(provenance)).not.toContain(root);

  // 校验暂存区记录已同步标记 archivedEntryId。
  const afterArchive = await callAgent<StagedGeneratedImage[]>({
    method: 'listStagedImages',
    input: { workId: work.id }
  });
  expect(afterArchive[0]!.archivedEntryId).toBe(savedEntry.id);

  // 再生成一张未归档图，然后测试清空未归档保留已归档项。
  const staged2 = await callAgent<StagedGeneratedImage[]>({
    method: 'generateImageManual',
    input: { requestId: 'manual-flow-2', workId: work.id, prompt: '未归档草图' }
  });
  expect(staged2).toHaveLength(1);
  const clearedCount = await callAgent<number>({
    method: 'clearUnarchivedStagedImages',
    input: { workId: work.id }
  });
  expect(clearedCount).toBe(1);
  const remaining = await callAgent<StagedGeneratedImage[]>({
    method: 'listStagedImages',
    input: { workId: work.id }
  });
  expect(remaining.map(item => item.id)).toEqual([staged[0]!.id]);

  // trashWork 不清理本机暂存区。
  const workStagingDir = join(root, 'generated', work.id);
  await callAgent({ method: 'trashWork', input: { commandId: randomUUID(), workId: work.id } });
  expect((await stat(workStagingDir)).isDirectory()).toBe(true);

  // purgeWork 永久删除作品时彻底清理本机暂存区。
  await callAgent({ method: 'purgeWork', input: { commandId: randomUUID(), workId: work.id } });
  await expect(stat(workStagingDir)).rejects.toMatchObject({ code: 'ENOENT' });
});

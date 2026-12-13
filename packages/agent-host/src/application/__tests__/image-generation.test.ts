import { createAssistantMessageEventStream, type ImageContent } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Type } from 'typebox';
import { afterEach, expect, it } from 'vitest';

import {
  generateImageToolName,
  type HostEvent,
  type ImageGenerationSettingsView,
  type StagedGeneratedImage
} from '../../protocol/index.ts';
import {
  app,
  capture,
  captured,
  create,
  offlineModel,
  open,
  options,
  restart,
  root,
  settled,
  setupHost,
  view,
  zeroUsage
} from './host-fixture.ts';

setupHost();

const png1x1Base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png1x1Bytes = Buffer.from(png1x1Base64, 'base64');

interface StubImageServer {
  url: string;
  requests: Array<{ method: string; url: string; body: string }>;
  close: () => Promise<void>;
}

const activeServers: StubImageServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

async function startStubImageServer(
  handler?: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>
): Promise<StubImageServer> {
  const requests: StubImageServer['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      if (handler) {
        void Promise.resolve(handler(req, res, body));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          created: 1_770_000_000,
          data: [{ b64_json: png1x1Base64 }],
          usage: { input_tokens: 12, output_tokens: 120, total_tokens: 132 }
        })
      );
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const stub: StubImageServer = {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
  activeServers.push(stub);
  return stub;
}

const visionModelRef = { provider: 'image-test-vision', id: 'vision-chat' };

function registerVisionProvider() {
  options.modelRuntime.registerProvider(visionModelRef.provider, {
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'offline-vision',
    api: 'image-test-vision',
    models: [{ id: visionModelRef.id, ...offlineModel, input: ['text' as const, 'image' as const] }],
    streamSimple: (target, context) => {
      captured.push(structuredClone(context.messages));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        stream.push({
          type: 'error',
          reason: 'error',
          error: {
            role: 'assistant',
            content: [],
            api: target.api,
            provider: target.provider,
            model: target.id,
            usage: zeroUsage,
            stopReason: 'error',
            errorMessage: '离线视觉捕获结束',
            timestamp: Date.now()
          }
        })
      );
      return stream;
    }
  });
}

async function saveOpenAiProfile(baseUrl: string, allowAgent: boolean): Promise<ImageGenerationSettingsView> {
  return (await app.execute({
    method: 'saveImageGenerationSettings',
    input: {
      allowAgent,
      defaultProfileId: 'stub-openai',
      profiles: [
        {
          id: 'stub-openai',
          name: '本地测试生图',
          api: 'openai-images',
          baseUrl,
          model: 'gpt-image-1',
          apiKey: 'sk-test-image-key'
        }
      ]
    }
  })) as ImageGenerationSettingsView;
}

function createNestedInvokerTool() {
  return defineTool({
    name: 'invoke_generate_image',
    label: '调用生图',
    description: '经嵌套调用路径测试 generate_image 授权边界',
    parameters: Type.Object({
      prompt: Type.String(),
      referencePaths: Type.Optional(Type.Array(Type.String())),
      referenceAttachmentIds: Type.Optional(Type.Array(Type.String()))
    }),
    async execute(_id, raw, _signal, _update, ctx) {
      const input = raw as { prompt: string; referencePaths?: string[]; referenceAttachmentIds?: string[] };
      const outcome = await ctx.executeTool(generateImageToolName, input);
      return {
        content: outcome.result.content,
        details: { isError: outcome.isError }
      };
    }
  });
}

it('默认关闭时 generate_image 未声明且强行嵌套调用被拒（0 上游请求）；支持全局与单会话三态切换及重开/分支保留', async () => {
  const server = await startStubImageServer();
  await restart({ tools: () => [createNestedInvokerTool()] });
  const events: HostEvent[] = [];
  const off = app.subscribe(event => events.push(event));

  const saved = await saveOpenAiProfile(server.url, false);
  expect(saved.allowAgent).toBe(false);
  expect(events.some(event => event.kind === 'image-settings' && !event.settings.allowAgent)).toBe(true);

  const id = await create(undefined, capture);
  expect(view(id).imageGenerationEnabled).toBeNull();
  expect(app.liveSession(id)!.getActiveToolNames()).not.toContain(generateImageToolName);

  // 通过嵌套工具调用即使绕过工具列表声明也会被 ToolAuthorizer 拦截，且不会触发审批或上游请求。
  const runNested = async (sessionId: string, prompt: string) => {
    const session = app.liveSession(sessionId)!;
    const callId = `call-${Math.random()}`;
    const userMsg = { role: 'user' as const, content: prompt, timestamp: Date.now() };
    const assistantMsg = {
      role: 'assistant' as const,
      api: 'application-capture',
      provider: capture.provider,
      model: capture.id,
      content: [{ type: 'toolCall' as const, id: callId, name: 'invoke_generate_image', arguments: { prompt } }],
      usage: zeroUsage,
      stopReason: 'toolUse' as const,
      timestamp: Date.now()
    };
    session.sessionManager.appendMessage(userMsg);
    session.sessionManager.appendMessage(assistantMsg);
    session.agent.state.messages = [...session.agent.state.messages, userMsg, assistantMsg];
    const res = await session.agent.state.tools
      .find(tool => tool.name === 'invoke_generate_image')!
      .execute(callId, { prompt });
    return {
      isError: Boolean((res.details as { isError?: boolean } | undefined)?.isError),
      text: res.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('\n')
    };
  };

  const autoApprove = app.subscribe(event => {
    if (event.kind === 'approval') {
      void app.execute({ method: 'approve', input: { id: event.approval.id, allow: true } });
    }
  });
  try {
    // 第一层守卫：关闭时工具已撤下声明，连嵌套调用也找不到工具且 0 上游请求。
    const blockedWhenGlobalOff = await runNested(id, '关闭状态下尝试生图');
    expect(blockedWhenGlobalOff.isError).toBe(true);
    expect(blockedWhenGlobalOff.text).toContain('not found');
    expect(server.requests).toHaveLength(0);

    // 全局开启后，已打开且未覆写的会话立即生效，且讨论/审阅/直接模式均保持可用。
    await saveOpenAiProfile(server.url, true);
    expect(app.liveSession(id)!.getActiveToolNames()).toContain(generateImageToolName);
    const cachedImageTool = app.liveSession(id)!.agent.state.tools.find(tool => tool.name === generateImageToolName)!;
    for (const mode of ['discuss', 'review', 'direct'] as const) {
      await app.execute({ method: 'mode', input: { id, mode } });
      expect(app.liveSession(id)!.getActiveToolNames()).toContain(generateImageToolName);
    }

    // 第二层守卫：单会话覆写关闭后，即使持有开启时缓存的工具引用强行调用，仍被 ToolAuthorizer 拦截。
    await app.execute({ method: 'setSessionImageGeneration', input: { id, enabled: false } });
    expect(view(id).imageGenerationEnabled).toBe(false);
    expect(app.liveSession(id)!.getActiveToolNames()).not.toContain(generateImageToolName);
    await expect(cachedImageTool.execute('stale-call-1', { prompt: '单会话禁用后尝试生图' })).rejects.toThrow(
      '未开启 Agent 自动生图'
    );
    expect(server.requests).toHaveLength(0);

    // 全局关闭 + 单会话显式开启：持久化并在关闭重开后保持。
    await saveOpenAiProfile(server.url, false);
    await app.execute({ method: 'setSessionImageGeneration', input: { id, enabled: true } });
    expect(view(id).imageGenerationEnabled).toBe(true);
    expect(app.liveSession(id)!.getActiveToolNames()).toContain(generateImageToolName);

    const file = view(id).file;
    await app.execute({ method: 'close', input: { id } });
    const reopened = await open({ file });
    expect(view(reopened).imageGenerationEnabled).toBe(true);
    expect(app.liveSession(reopened)!.getActiveToolNames()).toContain(generateImageToolName);

    // 恢复跟随全局（null）后即刻回落到全局 false。
    await app.execute({ method: 'setSessionImageGeneration', input: { id: reopened, enabled: null } });
    expect(view(reopened).imageGenerationEnabled).toBeNull();
    expect(app.liveSession(reopened)!.getActiveToolNames()).not.toContain(generateImageToolName);
  } finally {
    autoApprove();
    off();
  }
});

it('generate_image 写会话附件与原生 usage、JSONL 不存 base64、按对话模型视觉能力动态水合图片块', async () => {
  const server = await startStubImageServer();
  registerVisionProvider();
  await saveOpenAiProfile(server.url, true);

  const id = await create(undefined, visionModelRef);
  const session = app.liveSession(id)!;
  const tool = session.agent.state.tools.find(item => item.name === generateImageToolName)!;
  expect(tool).toBeDefined();

  // 先写入一条作者消息，模拟真实对话轮次。
  session.sessionManager.appendMessage({ role: 'user', content: '帮我画一张冷雨夜的古城门', timestamp: Date.now() });
  const result = await tool.execute('img-call-1', {
    prompt: '冷雨夜的古城门，油画质感',
    aspectRatio: '16:9',
    size: '2K'
  });

  expect(server.requests).toHaveLength(1);
  // 工具直接返回轻量文本摘要，不把 base64 写进 JSONL。
  expect(result.content).toHaveLength(1);
  expect(result.content[0]!.type).toBe('text');
  const details = result.details as {
    generatedImages: Array<{ attachmentId: string; fileName: string; mimeType: string }>;
  };
  expect(details.generatedImages).toHaveLength(1);
  const attachmentId = details.generatedImages[0]!.attachmentId;

  // 确认文件落盘在当前会话附件目录，且可通过 locateAttachment 定位。
  const located = (await app.execute({
    method: 'locateAttachment',
    input: { id, attachmentId }
  })) as { path: string; mimeType: string };
  expect(located.mimeType).toBe('image/png');
  const fileBytes = await readFile(located.path);
  expect(fileBytes.equals(png1x1Bytes)).toBe(true);

  // 确认原生 sessionManager 记入了 kind === 'image' 的 usage 记录。
  const usageEntries = session.sessionManager
    .getEntries()
    .filter(entry => entry.type === 'usage' && (entry as { kind?: string }).kind === 'image');
  expect(usageEntries).toHaveLength(1);

  // 将工具结果写入会话记录后，校验视图投影与 JSONL 体积轻量（不含 base64）。
  session.sessionManager.appendMessage({
    role: 'assistant',
    api: 'image-test-vision',
    provider: visionModelRef.provider,
    model: visionModelRef.id,
    content: [{ type: 'toolCall', id: 'img-call-1', name: generateImageToolName, arguments: { prompt: '冷雨夜' } }],
    usage: zeroUsage,
    stopReason: 'toolUse',
    timestamp: Date.now()
  });
  session.sessionManager.appendMessage({
    role: 'toolResult',
    toolCallId: 'img-call-1',
    toolName: generateImageToolName,
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: Date.now()
  });

  const rawJsonl = await readFile(view(id).file, 'utf8');
  expect(rawJsonl).not.toContain(png1x1Base64);

  // 视觉对话模型在下一轮请求时，context 钩子应动态注入 image 内容块。
  captured.length = 0;
  let done = settled();
  await app.execute({ method: 'prompt', input: { id, text: '这张图氛围够暗吗？' } });
  await done;

  const visionToolResult = captured[0]!.find(
    message => message.role === 'toolResult' && message.toolCallId === 'img-call-1'
  )!;
  expect(Array.isArray(visionToolResult.content)).toBe(true);
  const visionBlocks = visionToolResult.content as Array<{ type: string } | ImageContent>;
  expect(visionBlocks.some(block => block.type === 'image')).toBe(true);

  // 切到纯文本模型继续对话时，context 钩子不注入 image 块，避免纯文本上游拒收。
  await app.execute({ method: 'model', input: { id, model: capture } });
  captured.length = 0;
  done = settled();
  await app.execute({ method: 'prompt', input: { id, text: '改成文字脚本描述' } });
  await done;

  const textOnlyToolResult = captured[0]!.find(
    message => message.role === 'toolResult' && message.toolCallId === 'img-call-1'
  )!;
  expect(Array.isArray(textOnlyToolResult.content)).toBe(true);
  expect((textOnlyToolResult.content as Array<{ type: string }>).some(block => block.type === 'image')).toBe(false);
});

it('referencePaths 边界：工作目录内自动放行；目录外走 fs_read 授权卡片，拒绝与迟到批准均不发上游请求，记住本会话后放行', async () => {
  const server = await startStubImageServer();
  await saveOpenAiProfile(server.url, true);

  const insideRef = join(options.cwd, 'inside-ref.png');
  await writeFile(insideRef, png1x1Bytes);

  const outsideDir = join(root, 'outside-refs');
  await mkdir(outsideDir, { recursive: true });
  const outsideRef1 = join(outsideDir, 'ref1.png');
  const outsideRef2 = join(outsideDir, 'ref2.png');
  await writeFile(outsideRef1, png1x1Bytes);
  await writeFile(outsideRef2, png1x1Bytes);

  const id = await create(undefined, capture);
  const runGenerate = (input: Record<string, unknown>, signal?: AbortSignal) =>
    app
      .liveSession(id)!
      .agent.state.tools.find(tool => tool.name === generateImageToolName)!
      .execute(`gen-${Math.random()}`, input, signal);

  // 1) 工作目录内参考图直接放行，不弹授权卡。
  await runGenerate({ prompt: '基于工作目录参考图', referencePaths: ['inside-ref.png'] });
  expect(app.snapshot().approvals).toEqual([]);
  expect(server.requests).toHaveLength(1);
  expect(server.requests[0]!.url).toContain('/images/edits');

  // 2) 外部参考图：弹出 fs_read 授权卡，拒绝则 0 新增上游请求。
  const deniedCall = runGenerate({ prompt: '外部参考图被拒绝', referencePaths: [outsideRef1] });
  await expect.poll(() => app.snapshot().approvals.length).toBe(1);
  const firstApproval = app.snapshot().approvals[0]!;
  expect(firstApproval.toolName).toBe(generateImageToolName);
  expect(firstApproval.remember?.capability).toBe('fs_read');
  await app.execute({ method: 'approve', input: { id: firstApproval.id, allow: false } });
  await expect(deniedCall).rejects.toThrow('工具调用未获授权');
  expect(server.requests).toHaveLength(1);

  // 3) 取消等待中的授权后，迟到批准必须报错且不得执行。
  const abortController = new AbortController();
  const abortedCall = runGenerate({ prompt: '外部参考图取消', referencePaths: [outsideRef1] }, abortController.signal);
  await expect.poll(() => app.snapshot().approvals.length).toBe(1);
  const abortedApprovalId = app.snapshot().approvals[0]!.id;
  abortController.abort();
  await expect(abortedCall).rejects.toThrow('调用已取消');
  await expect(app.execute({ method: 'approve', input: { id: abortedApprovalId, allow: true } })).rejects.toThrow(
    '授权请求已结束'
  );
  expect(server.requests).toHaveLength(1);

  // 4) 允许并记住到本会话后，同目录下的第二张参考图直接自动放行。
  const allowedCall = runGenerate({ prompt: '记住本会话目录授权', referencePaths: [outsideRef1] });
  await expect.poll(() => app.snapshot().approvals.length).toBe(1);
  await app.execute({
    method: 'approve',
    input: { id: app.snapshot().approvals[0]!.id, allow: true, scope: 'session' }
  });
  await allowedCall;
  expect(server.requests).toHaveLength(2);

  await runGenerate({ prompt: '同目录第二张图免审批', referencePaths: [outsideRef2] });
  expect(app.snapshot().approvals).toEqual([]);
  expect(server.requests).toHaveLength(3);
});

it('手动生图支持暂存区事件、取消中止、删除单张与清空未归档，并按 requestId 独立控制', async () => {
  let releasePending!: () => void;
  let pendingHit!: () => void;
  const pendingArrived = new Promise<void>(resolve => {
    pendingHit = resolve;
  });

  const server = await startStubImageServer((req, res) => {
    if (req.url?.includes('generations')) {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    }
    if (server.requests.length === 2) {
      pendingHit();
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: png1x1Base64 }] }));
        }
      }, 30_000);
      releasePending = () => {
        clearTimeout(timer);
        if (!res.writableEnded) res.destroy();
      };
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png1x1Base64 }] }));
  });

  await saveOpenAiProfile(server.url, false);
  const events: HostEvent[] = [];
  const off = app.subscribe(event => events.push(event));

  try {
    // 手动生图不受 allowAgent: false 影响。
    const staged = (await app.execute({
      method: 'generateImageManual',
      input: {
        requestId: 'req-1',
        workId: 'work-manual-1',
        prompt: '雪山书院清晨',
        aspectRatio: '16:9'
      }
    })) as StagedGeneratedImage[];
    expect(staged).toHaveLength(1);
    expect(events.some(event => event.kind === 'staged-images' && event.workId === 'work-manual-1')).toBe(true);

    const located = (await app.execute({
      method: 'locateStagedImage',
      input: { workId: 'work-manual-1', imageId: staged[0]!.id }
    })) as { item: StagedGeneratedImage; path: string };
    expect((await stat(located.path)).isFile()).toBe(true);

    // 取消进行中的手动生图请求。
    const slowPromise = app.execute({
      method: 'generateImageManual',
      input: {
        requestId: 'req-cancel',
        workId: 'work-manual-1',
        prompt: '需要取消的生图'
      }
    });
    await pendingArrived;
    const cancelled = await app.execute({ method: 'cancelImageGeneration', input: { requestId: 'req-cancel' } });
    expect(cancelled).toBe(true);
    await expect(slowPromise).rejects.toThrow(/取消|aborted|abort/i);
    releasePending?.();

    // 删除单张 & 清空未归档。
    const deleted = await app.execute({
      method: 'deleteStagedImage',
      input: { workId: 'work-manual-1', imageId: staged[0]!.id }
    });
    expect(deleted).toBe(true);
    expect(await app.execute({ method: 'listStagedImages', input: { workId: 'work-manual-1' } })).toEqual([]);
  } finally {
    off();
  }
});

it('会话内 generate_image 归档到资料树后写入原生 chaptale-image-archived，关闭重开仍保留 archivedEntryId', async () => {
  const server = await startStubImageServer();
  const capturedArchiveCalls: Array<Record<string, unknown>> = [];
  const stubCreation = {
    useWork: (_workId: string, run: () => Promise<unknown>) => run(),
    workFilesDir: (workId: string) => join(root, 'work-files', workId),
    executeAuthor: (command: { method: string }) => {
      if (command.method === 'listWorks') return { ok: true, value: [] };
      return { ok: true, value: [] };
    },
    addGeneratedImageFile: async (input: Record<string, unknown>) => {
      capturedArchiveCalls.push(input);
      return {
        ok: true,
        value: {
          id: 'archived-entry-99',
          workId: input.workId,
          parentId: null,
          section: 'resource',
          kind: 'file',
          title: '归档图',
          fileName: input.fileName,
          format: null,
          position: 0,
          revisionId: 'rev-1',
          wordCount: 0,
          updatedAt: Date.now()
        }
      };
    }
  };
  await restart({ creation: stubCreation as unknown as typeof options.creation });
  await saveOpenAiProfile(server.url, true);

  const id = await create(undefined, capture);
  const session = app.liveSession(id)!;
  const tool = session.agent.state.tools.find(item => item.name === generateImageToolName)!;
  const result = await tool.execute('archive-call-1', { prompt: '雨中茶馆' });
  const details = result.details as { generatedImages: Array<{ attachmentId: string }> };
  const attachmentId = details.generatedImages[0]!.attachmentId;

  await session.agent.prompt({
    role: 'toolResult',
    toolCallId: 'archive-call-1',
    toolName: generateImageToolName,
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: Date.now()
  });

  const savedEntry = (await app.execute({
    method: 'saveGeneratedImage',
    input: {
      commandId: 'cmd-archive-1',
      workId: 'work-archive-1',
      parentId: null,
      fileName: '雨中茶馆',
      source: { kind: 'session', sessionId: id, attachmentId }
    }
  })) as { id: string };
  expect(savedEntry.id).toBe('archived-entry-99');
  expect(capturedArchiveCalls).toHaveLength(1);
  expect(capturedArchiveCalls[0]!.fileName).toBe('雨中茶馆.png');
  expect(capturedArchiveCalls[0]!.imageGeneration).toMatchObject({
    prompt: '雨中茶馆',
    source: 'agent',
    sourceSessionId: session.sessionId
  });

  // 内存视图立即反映已归档条目 ID。
  const toolMsg = view(id).messages.find(msg => msg.role === 'toolResult')!;
  expect(toolMsg.toolInfo?.generatedImages?.[0]?.archivedEntryId).toBe('archived-entry-99');

  // 关闭并重新打开历史文件，archivedEntryId 经原生 custom entry 持久化恢复。
  const file = view(id).file;
  await app.execute({ method: 'close', input: { id } });
  const reopened = await open({ file });
  const reopenedToolMsg = view(reopened).messages.find(msg => msg.role === 'toolResult')!;
  expect(reopenedToolMsg.toolInfo?.generatedImages?.[0]?.archivedEntryId).toBe('archived-entry-99');
});

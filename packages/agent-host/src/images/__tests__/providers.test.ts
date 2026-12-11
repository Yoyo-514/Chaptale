import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ImageGenerationApi } from '../../protocol/index.ts';
import { ImageGenerationConfiguration } from '../config.ts';
import { renderComfyWorkflow } from '../providers/comfyui.ts';
import { HostImageGenerationService } from '../service.ts';
import { ImageStagingStore } from '../staging.ts';

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const pngBase64 = pngBytes.toString('base64');

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface StubServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function startStubServer(
  handler: (req: RecordedRequest, res: ServerResponse) => Promise<void> | void
): Promise<StubServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const record: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: await readBody(req)
    };
    requests.push(record);
    try {
      await handler(record, res);
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

const sampleComfyWorkflow = JSON.stringify({
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: '{{seed}}',
      steps: '{{steps}}',
      cfg: '{{cfg}}',
      denoise: '{{denoise}}'
    }
  },
  '5': {
    class_type: 'EmptyLatentImage',
    inputs: { width: '{{width}}', height: '{{height}}' }
  },
  '6': {
    class_type: 'CLIPTextEncode',
    inputs: { text: 'masterpiece, {{prompt}}' }
  },
  '7': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '{{negative_prompt}}' }
  },
  '10': {
    class_type: 'LoadImage',
    inputs: { image: '{{image_1}}' }
  }
});

describe('六种生图协议适配、零重试与取消行为', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createService(comfyPollIntervalMs = 20): Promise<{
    root: string;
    service: HostImageGenerationService;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'chaptale-img-svc-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const config = new ImageGenerationConfiguration(join(root, 'config'));
    const staging = new ImageStagingStore(join(root, 'generated'));
    const service = new HostImageGenerationService({ config, staging, comfyPollIntervalMs });
    return { root, service };
  }

  async function createServerWithCleanup(
    handler: (req: RecordedRequest, res: ServerResponse) => Promise<void> | void
  ): Promise<StubServer> {
    const stub = await startStubServer(handler);
    cleanups.push(() => stub.close());
    return stub;
  }

  it('openai-images 支持文生图（含 url 拉图）、图生图（multipart /images/edits）与鉴权头', async () => {
    const server = await createServerWithCleanup((req, res) => {
      if (req.url === '/v1/images/generations') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [{ url: `${server.baseUrl}/files/out.png`, revised_prompt: '修正后的描述' }],
            usage: { input_tokens: 12, output_tokens: 80, total_tokens: 92 }
          })
        );
        return;
      }
      if (req.url === '/files/out.png') {
        res.setHeader('Content-Type', 'image/png');
        res.end(pngBytes);
        return;
      }
      if (req.url === '/v1/images/edits') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ b64_json: pngBase64 }] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const { root, service } = await createService();
    await service.saveSettings({
      allowAgent: false,
      defaultProfileId: 'openai',
      profiles: [
        {
          id: 'openai',
          name: 'OpenAI',
          api: 'openai-images',
          baseUrl: `${server.baseUrl}/v1`,
          model: 'gpt-image-1',
          apiKey: 'sk-openai'
        }
      ]
    });

    const txt2img = await service.generate({
      prompt: '雨夜古镇石板路',
      aspectRatio: '16:9',
      source: 'manual'
    });
    expect(txt2img.images).toHaveLength(1);
    expect(txt2img.images[0]?.mimeType).toBe('image/png');
    expect(txt2img.texts).toEqual(['修正后的描述']);
    expect(txt2img.generation.usage).toEqual({ inputTokens: 12, outputTokens: 80, totalTokens: 92 });

    const genReq = server.requests[0]!;
    expect(genReq.headers.authorization).toBe('Bearer sk-openai');
    const genBody = JSON.parse(genReq.body.toString('utf8')) as Record<string, unknown>;
    expect(genBody.size).toBe('1536x1024');
    // gpt-image-* 不附带 response_format
    expect('response_format' in genBody).toBe(false);

    // 传本机路径参考图走 /images/edits，且溯源摘要不泄露绝对路径
    const refPath = join(root, 'hero-ref.png');
    await writeFile(refPath, pngBytes);
    const img2img = await service.generate({
      prompt: '换装为冬装大衣',
      references: [{ kind: 'path', path: refPath }],
      source: 'manual'
    });
    expect(img2img.images).toHaveLength(1);
    expect(img2img.generation.references).toEqual([{ kind: 'local_file', label: 'hero-ref.png' }]);
    expect(JSON.stringify(img2img.generation.references)).not.toContain(root);
    const editReq = server.requests.find(item => item.url === '/v1/images/edits');
    expect(editReq).toBeDefined();
    expect(editReq!.headers['content-type']).toContain('multipart/form-data');
  });

  it('google-gemini-images 正确发送 x-goog-api-key、imageConfig 与 inlineData 参考图', async () => {
    const server = await createServerWithCleanup((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: '已生成角色概念图' }, { inlineData: { mimeType: 'image/png', data: pngBase64 } }]
              }
            }
          ],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 1290, totalTokenCount: 1315 }
        })
      );
    });

    const { service } = await createService();
    await service.saveSettings({
      allowAgent: false,
      defaultProfileId: 'gemini',
      profiles: [
        {
          id: 'gemini',
          name: 'Gemini',
          api: 'google-gemini-images',
          baseUrl: `${server.baseUrl}/v1beta`,
          model: 'gemini-2.5-flash-image',
          apiKey: 'gk-test'
        }
      ]
    });

    const result = await service.generate({
      prompt: '月下白发剑士',
      aspectRatio: '3:4',
      size: '2K',
      references: [{ kind: 'bytes', name: 'sketch.png', mimeType: 'image/png', data: pngBytes }],
      source: 'manual'
    });

    expect(result.images).toHaveLength(1);
    expect(result.texts).toEqual(['已生成角色概念图']);
    expect(result.generation.usage).toEqual({ inputTokens: 25, outputTokens: 1290, totalTokens: 1315 });

    const req = server.requests[0]!;
    expect(req.url).toBe('/v1beta/models/gemini-2.5-flash-image:generateContent');
    expect(req.headers['x-goog-api-key']).toBe('gk-test');
    const body = JSON.parse(req.body.toString('utf8')) as {
      contents: Array<{ parts: unknown[] }>;
      generationConfig: { imageConfig: Record<string, string> };
    };
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '3:4', imageSize: '2K' });
    expect(body.contents[0]?.parts).toHaveLength(2);
  });

  it('openrouter-chat-images 与 openrouter-images 直接经 pi-ai 内置协议收发并解析用量', async () => {
    const server = await createServerWithCleanup((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/chat/completions') {
        res.end(
          JSON.stringify({
            id: 'or-chat-1',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: '完成构图',
                  images: [{ image_url: { url: `data:image/png;base64,${pngBase64}` } }]
                }
              }
            ],
            usage: { prompt_tokens: 15, completion_tokens: 100, total_tokens: 115, is_byok: false, cost: 0.04 }
          })
        );
        return;
      }
      if (req.url === '/api/v1/images') {
        res.end(
          JSON.stringify({
            data: [{ b64_json: pngBase64, media_type: 'image/png' }],
            usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60, cost: 0.02 }
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const { service } = await createService();
    await service.saveSettings({
      allowAgent: false,
      defaultProfileId: 'or-chat',
      profiles: [
        {
          id: 'or-chat',
          name: 'OpenRouter Chat',
          api: 'openrouter-chat-images',
          baseUrl: `${server.baseUrl}/api/v1`,
          model: 'google/gemini-2.5-flash-image',
          apiKey: 'or-key'
        },
        {
          id: 'or-img',
          name: 'OpenRouter Images',
          api: 'openrouter-images',
          baseUrl: `${server.baseUrl}/api/v1`,
          model: 'black-forest-labs/flux.2-pro',
          apiKey: 'or-key'
        }
      ]
    });

    const chatResult = await service.generate({
      profileId: 'or-chat',
      prompt: '蒸汽朋克钟楼',
      aspectRatio: '16:9',
      size: '2K',
      source: 'manual'
    });
    expect(chatResult.images).toHaveLength(1);
    expect(chatResult.generation.usage?.cost).toBeCloseTo(0.04);

    const imgResult = await service.generate({
      profileId: 'or-img',
      prompt: '雾中灯塔',
      aspectRatio: '3:4',
      size: '1K',
      references: [{ kind: 'bytes', name: 'ref.png', data: pngBytes }],
      source: 'manual'
    });
    expect(imgResult.images).toHaveLength(1);
    expect(imgResult.generation.usage?.cost).toBeCloseTo(0.02);
    const imgPayload = JSON.parse(server.requests[1]!.body.toString('utf8')) as Record<string, unknown>;
    expect(imgPayload.aspect_ratio).toBe('3:4');
    expect(imgPayload.resolution).toBe('1K');
    expect(Array.isArray(imgPayload.input_references)).toBe(true);
  });

  it('sd-webui 支持模型发现、txt2img 与 img2img 参数映射', async () => {
    const server = await createServerWithCleanup((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/sdapi/v1/sd-models') {
        res.end(JSON.stringify([{ model_name: 'animagineXL.safetensors' }, { title: 'fluxDev.safetensors' }]));
        return;
      }
      if (req.url === '/sdapi/v1/txt2img' || req.url === '/sdapi/v1/img2img') {
        res.end(JSON.stringify({ images: [pngBase64] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const { service } = await createService();
    const profile = {
      id: 'sd-local',
      name: '本地 SD',
      api: 'sd-webui' as const,
      baseUrl: server.baseUrl,
      model: 'animagineXL.safetensors'
    };

    const probe = await service.testProfile({ profile });
    expect(probe.ok).toBe(true);
    expect(probe.models).toEqual(['animagineXL.safetensors', 'fluxDev.safetensors']);

    await service.saveSettings({ allowAgent: false, defaultProfileId: 'sd-local', profiles: [profile] });

    await service.generate({
      prompt: '樱花校园',
      negativePrompt: 'lowres, blurry',
      aspectRatio: '3:4',
      size: '1K',
      seed: 42,
      steps: 28,
      cfgScale: 6.5,
      samplerName: 'DPM++ 2M Karras',
      source: 'manual'
    });

    const txtReq = server.requests.find(item => item.url === '/sdapi/v1/txt2img')!;
    const txtBody = JSON.parse(txtReq.body.toString('utf8')) as Record<string, unknown>;
    expect(txtBody).toMatchObject({
      prompt: '樱花校园',
      negative_prompt: 'lowres, blurry',
      width: 896,
      height: 1152,
      seed: 42,
      steps: 28,
      cfg_scale: 6.5,
      sampler_name: 'DPM++ 2M Karras',
      override_settings: { sd_model_checkpoint: 'animagineXL.safetensors' }
    });

    await service.generate({
      prompt: '转为夕阳氛围',
      denoisingStrength: 0.45,
      references: [{ kind: 'bytes', name: 'base.png', data: pngBytes }],
      source: 'manual'
    });
    const imgReq = server.requests.find(item => item.url === '/sdapi/v1/img2img')!;
    const imgBody = JSON.parse(imgReq.body.toString('utf8')) as Record<string, unknown>;
    expect(imgBody.denoising_strength).toBe(0.45);
    expect(imgBody.init_images).toEqual([`data:image/png;base64,${pngBase64}`]);
  });

  it('comfyui 完成 AST 占位符替换、参考图上传、轮询拉图，并在取消时发送 /interrupt', async () => {
    // 校验纯 AST 替换：数字占位符保留 JSON number 类型，字符串占位符内插，未声明 {{image_1}} 时显式拒绝参考图
    const rendered = renderComfyWorkflow(sampleComfyWorkflow, {
      prompt: '海边灯塔',
      negativePrompt: 'watermark',
      width: 1344,
      height: 768,
      seed: 999,
      steps: 24,
      cfg: 7.5,
      denoise: 0.6,
      images: ['uploaded/ref-1.png']
    });
    expect((rendered['3'] as { inputs: Record<string, unknown> }).inputs).toEqual({
      seed: 999,
      steps: 24,
      cfg: 7.5,
      denoise: 0.6
    });
    expect((rendered['6'] as { inputs: { text: string } }).inputs.text).toBe('masterpiece, 海边灯塔');
    expect((rendered['10'] as { inputs: { image: string } }).inputs.image).toBe('uploaded/ref-1.png');

    expect(() =>
      renderComfyWorkflow(JSON.stringify({ '1': { inputs: { text: '{{prompt}}' } } }), {
        prompt: 'a',
        negativePrompt: '',
        width: 1024,
        height: 1024,
        seed: 1,
        steps: 20,
        cfg: 7,
        denoise: 1,
        images: ['ref.png']
      })
    ).toThrow(/\{\{image_1\}\}/);

    let historyCalls = 0;
    let interruptCalled = false;
    let stallHistory = false;

    const server = await createServerWithCleanup((req, res) => {
      if (req.url === '/system_stats') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ system: { os: 'nt' } }));
        return;
      }
      if (req.url === '/upload/image') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ name: 'ref-uploaded.png', subfolder: 'chaptale' }));
        return;
      }
      if (req.url === '/prompt') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ prompt_id: 'job-123' }));
        return;
      }
      if (req.url === '/history/job-123') {
        historyCalls += 1;
        res.setHeader('Content-Type', 'application/json');
        if (stallHistory || historyCalls < 2) {
          res.end(JSON.stringify({}));
          return;
        }
        res.end(
          JSON.stringify({
            'job-123': {
              status: { status_str: 'success', completed: true },
              outputs: {
                '9': { images: [{ filename: 'ComfyUI_0001.png', subfolder: 'out', type: 'output' }] }
              }
            }
          })
        );
        return;
      }
      if (req.url.startsWith('/view?')) {
        res.setHeader('Content-Type', 'image/png');
        res.end(pngBytes);
        return;
      }
      if (req.url === '/interrupt') {
        interruptCalled = true;
        res.statusCode = 200;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const { service } = await createService(15);
    const profile = {
      id: 'comfy-local',
      name: 'ComfyUI',
      api: 'comfyui' as const,
      baseUrl: server.baseUrl,
      model: 'Flux 工作流',
      comfyWorkflowJson: sampleComfyWorkflow
    };
    expect((await service.testProfile({ profile })).ok).toBe(true);
    await service.saveSettings({ allowAgent: false, defaultProfileId: 'comfy-local', profiles: [profile] });

    // 手动生图成功写入作品暂存区
    const staged = await service.generateManual({
      requestId: 'req-ok',
      workId: 'work-comfy',
      prompt: '雪夜木屋',
      negativePrompt: 'blur',
      aspectRatio: '16:9',
      seed: 7,
      steps: 16,
      cfgScale: 5,
      denoisingStrength: 0.7,
      references: [{ kind: 'bytes', name: 'init.png', data: pngBytes }]
    });
    expect(staged).toHaveLength(1);
    const located = await service.locateStaged('work-comfy', staged[0]!.id);
    expect(Buffer.compare(await readFile(located.path), pngBytes)).toBe(0);

    // 取消进行中的手动生图必须触发 /interrupt 且不留暂存记录
    stallHistory = true;
    const pending = service.generateManual({
      requestId: 'req-cancel',
      workId: 'work-comfy',
      prompt: '漫长渲染'
    });
    await new Promise(resolve => setTimeout(resolve, 45));
    expect(service.cancelManual('req-cancel')).toBe(true);
    await expect(pending).rejects.toThrow(/取消/);
    expect(interruptCalled).toBe(true);
    expect(await service.listStaged('work-comfy')).toHaveLength(1);
  });

  it.each<ImageGenerationApi>([
    'openai-images',
    'google-gemini-images',
    'openrouter-chat-images',
    'openrouter-images',
    'sd-webui',
    'comfyui'
  ])('协议 %s 遭遇上游 HTTP 429/500 失败时绝不自动重试（上游仅收到 1 次请求）', async api => {
    const server = await createServerWithCleanup((_req, res) => {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
    });

    const { service } = await createService(10);
    await service.saveSettings({
      allowAgent: false,
      defaultProfileId: 'p',
      profiles: [
        {
          id: 'p',
          name: `Test ${api}`,
          api,
          baseUrl: server.baseUrl,
          model: 'test-model',
          apiKey: 'test-key',
          ...(api === 'comfyui' ? { comfyWorkflowJson: sampleComfyWorkflow } : {})
        }
      ]
    });

    await expect(service.generate({ prompt: '测试防重复计费', source: 'manual' })).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
  });
});

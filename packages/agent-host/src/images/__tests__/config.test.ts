import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ImageGenerationConfiguration, validateComfyWorkflowJson } from '../config.ts';

const validComfyWorkflow = JSON.stringify({
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: '{{seed}}',
      steps: '{{steps}}',
      cfg: '{{cfg}}',
      denoise: '{{denoise}}'
    }
  },
  '6': {
    class_type: 'CLIPTextEncode',
    inputs: { text: '{{prompt}}' }
  }
});

describe('图像生成配置与校验', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'chaptale-img-cfg-'));
    dirs.push(dir);
    return dir;
  }

  it('生图只转用作者为新来源选中的密钥和请求头，测试不改原档案', async () => {
    const config = new ImageGenerationConfiguration(await makeTempDir());
    const profile = {
      id: 'draw',
      name: '插画',
      api: 'openai-images' as const,
      model: 'image',
      baseUrl: 'https://draw.invalid/v1',
      headers: { 'X-Team': 'old', 'X-Private': 'saved' }
    };
    const settings = { allowAgent: false, defaultProfileId: 'draw' };
    await config.save({ ...settings, profiles: [{ ...profile, apiKey: 'saved' }] });
    const other = { ...profile, baseUrl: 'http://draw.invalid/v2' };
    const transfer = { from: 'https://draw.invalid', to: 'http://draw.invalid', apiKey: true, headers: ['X-Team'] };
    expect(await config.resolveProfile(other)).not.toHaveProperty('apiKey');
    expect(await config.resolveProfile(other)).not.toHaveProperty('headers');
    expect(await config.resolveProfile({ ...other, transfer })).toMatchObject({ apiKey: 'saved' });
    expect((await config.resolveProfile({ ...other, transfer })).headers).toEqual({ 'X-Team': 'old' });
    const third = {
      ...other,
      transfer,
      baseUrl: 'https://other.invalid/v1',
      headers: { ...profile.headers, 'X-Team': 'new' }
    };
    expect((await config.resolveProfile(third)).headers).toEqual({ 'X-Team': 'new' });
    expect(await config.resolveProfile(third)).not.toHaveProperty('apiKey');
    expect(await config.resolveProfile({ ...profile, baseUrl: 'https://DRAW.invalid:443/v2' })).toMatchObject({
      apiKey: 'saved',
      headers: profile.headers
    });
    await config.save({ ...settings, profiles: [other] });
    const stored = (await config.settings()).profiles[0]!;
    expect(stored).not.toHaveProperty('apiKey');
    expect(stored).not.toHaveProperty('headers');
  });

  it('未初始化时返回关闭 Agent 生图的空配置，保存后脱敏返回视图并保留/清空密钥', async () => {
    const dir = await makeTempDir();
    const config = new ImageGenerationConfiguration(dir);

    expect(await config.view()).toEqual({
      allowAgent: false,
      defaultProfileId: null,
      profiles: []
    });

    const saved = await config.save({
      allowAgent: true,
      defaultProfileId: 'openai-main',
      profiles: [
        {
          id: 'openai-main',
          name: 'OpenAI 绘图',
          api: 'openai-images',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-image-1',
          apiKey: 'sk-secret-1',
          defaults: { aspectRatio: '3:4', size: '2K' }
        }
      ]
    });

    expect(saved.allowAgent).toBe(true);
    expect(saved.defaultProfileId).toBe('openai-main');
    expect(saved.profiles).toHaveLength(1);
    expect(saved.profiles[0]).toMatchObject({
      id: 'openai-main',
      hasApiKey: true,
      defaults: { aspectRatio: '3:4', size: '2K' }
    });
    expect('apiKey' in saved.profiles[0]!).toBe(false);

    // 磁盘持久化完整配置且重新实例化后仍可读
    const rawText = await readFile(join(dir, 'image-generation.json'), 'utf8');
    expect(rawText).toContain('sk-secret-1');

    // 省略 apiKey 时沿用已存密钥
    const reloaded = new ImageGenerationConfiguration(dir);
    await reloaded.save({
      allowAgent: false,
      defaultProfileId: 'openai-main',
      profiles: [
        {
          id: 'openai-main',
          name: 'OpenAI 绘图（改名）',
          api: 'openai-images',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-image-1'
        }
      ]
    });
    expect((await reloaded.settings()).profiles[0]?.apiKey).toBe('sk-secret-1');

    // resolveProfile 测试未保存改动时也能继承已有档案密钥
    const resolved = await reloaded.resolveProfile(
      {
        id: 'openai-main',
        name: '临时测试',
        api: 'openai-images',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1'
      },
      'openai-main'
    );
    expect(resolved.apiKey).toBe('sk-secret-1');

    // 本地 SD WebUI 拉取模型前尚未填写模型名，resolveProfile 仍应放行连通性测试
    const sdDraft = await reloaded.resolveProfile({
      id: 'sd-draft',
      name: '',
      api: 'sd-webui',
      baseUrl: 'http://127.0.0.1:7860',
      model: ''
    });
    expect(sdDraft.model).toBe('');
    expect(sdDraft.baseUrl).toBe('http://127.0.0.1:7860');

    // clearApiKey 为 true 时彻底清空密钥
    const cleared = await reloaded.save({
      allowAgent: false,
      defaultProfileId: 'openai-main',
      profiles: [
        {
          id: 'openai-main',
          name: 'OpenAI 绘图（无密钥）',
          api: 'openai-images',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-image-1',
          clearApiKey: true
        }
      ]
    });
    expect(cleared.profiles[0]?.hasApiKey).toBe(false);
    expect((await reloaded.settings()).profiles[0]?.apiKey).toBeUndefined();
  });

  it('拦截非法协议、无效 URL、重复档案 ID、缺失默认档案与不合法的 ComfyUI 工作流', async () => {
    const dir = await makeTempDir();
    const config = new ImageGenerationConfiguration(dir);

    await expect(
      config.save({
        allowAgent: false,
        defaultProfileId: null,
        profiles: [
          {
            id: 'bad-url',
            name: '坏地址',
            api: 'openai-images',
            baseUrl: 'file:///etc/passwd',
            model: 'gpt-image-1'
          }
        ]
      })
    ).rejects.toThrow(/http/i);

    await expect(
      config.save({
        allowAgent: false,
        defaultProfileId: 'missing',
        profiles: [
          {
            id: 'p1',
            name: '档案一',
            api: 'sd-webui',
            baseUrl: 'http://127.0.0.1:7860',
            model: 'sdxl.safetensors'
          }
        ]
      })
    ).rejects.toThrow(/默认生图档案不存在/);

    await expect(
      config.save({
        allowAgent: false,
        defaultProfileId: 'dup',
        profiles: [
          { id: 'dup', name: 'A', api: 'sd-webui', baseUrl: 'http://127.0.0.1:7860', model: 'a.safetensors' },
          { id: 'dup', name: 'B', api: 'sd-webui', baseUrl: 'http://127.0.0.1:7860', model: 'b.safetensors' }
        ]
      })
    ).rejects.toThrow(/重复/);

    expect(() => validateComfyWorkflowJson('not-json')).toThrow(/无法解析/);
    expect(() => validateComfyWorkflowJson('[]')).toThrow(/JSON 对象/);
    expect(() => validateComfyWorkflowJson('{}')).toThrow(/不能为空对象/);
    expect(() => validateComfyWorkflowJson(JSON.stringify({ '1': { inputs: { text: 'hello' } } }))).toThrow(
      /\{\{prompt\}\}/
    );

    const comfySaved = await config.save({
      allowAgent: false,
      defaultProfileId: 'comfy',
      profiles: [
        {
          id: 'comfy',
          name: '本地 ComfyUI',
          api: 'comfyui',
          baseUrl: 'http://127.0.0.1:8188',
          model: '',
          comfyWorkflowJson: validComfyWorkflow
        }
      ]
    });
    expect(comfySaved.profiles[0]?.model).toBe('本地 ComfyUI');
  });
});

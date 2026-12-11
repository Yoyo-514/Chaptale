import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesFunction,
  ImagesOptions
} from '@earendil-works/pi-ai';
import { generateImages as generateOpenRouterChatImages } from '@earendil-works/pi-ai/api/openrouter-chat-images';
import { generateImages as generateOpenRouterImages } from '@earendil-works/pi-ai/api/openrouter-images';

import type { ImageGenerationApi, TestImageProfileResult } from '../../protocol/index.ts';
import { validateComfyWorkflowJson, type StoredImageProfile } from '../config.ts';
import { mergeHeaders, normalizeHttpError } from '../params.ts';
import { generateComfyUiImages, testComfyUiConnection } from './comfyui.ts';
import { generateGoogleGeminiImages } from './google-gemini.ts';
import { generateOpenAiImages } from './openai-images.ts';
import { discoverSdWebuiModels, generateSdWebuiImages } from './sd-webui.ts';

/**
 * 统一生图协议分发表：
 * - openrouter-chat-images / openrouter-images 直接复用 pi-ai 官方原生实现；
 * - openai-images / google-gemini-images / sd-webui / comfyui 使用同签名的 Chaptale 协议适配器。
 */
const imageProviders: Record<ImageGenerationApi, ImagesFunction<ImagesOptions>> = {
  'openrouter-chat-images': generateOpenRouterChatImages,
  'openrouter-images': generateOpenRouterImages,
  'openai-images': generateOpenAiImages,
  'google-gemini-images': generateGoogleGeminiImages,
  'sd-webui': generateSdWebuiImages,
  comfyui: generateComfyUiImages
};

/** 将已保存的生图档案转为 pi ImageModel，供统一 ImagesFunction 签名调度。 */
export function toPiImageModel(profile: StoredImageProfile): ImageModel<ImageApi> {
  return {
    type: 'image',
    id: profile.model,
    name: profile.name,
    api: profile.api as ImageApi,
    provider: profile.api,
    baseUrl: profile.baseUrl,
    input: profile.supportsReferenceImages === false ? ['text'] : ['text', 'image'],
    output: ['image', 'text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(profile.headers ? { headers: profile.headers } : {})
  };
}

/** 按生图档案声明的协议派发单次生图请求（强制 maxRetries: 0）。 */
export function dispatchImageGeneration(
  profile: StoredImageProfile,
  context: ImagesContext,
  options?: ImagesOptions
): Promise<AssistantImages> {
  const provider = imageProviders[profile.api];
  return provider(toPiImageModel(profile), context, {
    ...options,
    maxRetries: 0
  });
}

/** 轻量连通性测试与模型发现（绝不触发计费生图请求）。 */
export async function testImageProfileConnection(
  profile: StoredImageProfile,
  signal?: AbortSignal
): Promise<TestImageProfileResult> {
  if (profile.api === 'sd-webui') {
    const models = await discoverSdWebuiModels(profile.baseUrl, {
      apiKey: profile.apiKey,
      headers: profile.headers,
      signal
    });
    return {
      ok: true,
      message: models.length > 0 ? `连接成功，发现 ${models.length} 个本地模型` : '连接成功，未返回本地模型列表',
      models
    };
  }

  if (profile.api === 'comfyui') {
    validateComfyWorkflowJson(profile.comfyWorkflowJson ?? '');
    await testComfyUiConnection(profile.baseUrl, {
      apiKey: profile.apiKey,
      headers: profile.headers,
      signal
    });
    return { ok: true, message: 'ComfyUI 连接成功，工作流模板校验通过' };
  }

  const base = `${profile.baseUrl.replace(/\/+$/u, '')}/`;
  if (profile.api === 'google-gemini-images') {
    const modelPath = profile.model.startsWith('models/')
      ? profile.model
      : `models/${encodeURIComponent(profile.model)}`;
    const response = await fetch(new URL(modelPath, base), {
      method: 'GET',
      headers: mergeHeaders(
        profile.headers,
        undefined,
        profile.apiKey ? { 'x-goog-api-key': profile.apiKey } : undefined
      ),
      signal
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(normalizeHttpError(response.status, text, 'Google Gemini'));
    }
    return { ok: true, message: `连接成功，已验证模型 ${profile.model}` };
  }

  const response = await fetch(new URL('models', base), {
    method: 'GET',
    headers: mergeHeaders(
      profile.headers,
      undefined,
      profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : undefined
    ),
    signal
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(normalizeHttpError(response.status, text, '图像服务'));
  }
  return { ok: true, message: '连接成功，接口与凭据可用' };
}

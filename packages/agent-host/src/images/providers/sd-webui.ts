import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ImagesOutputContent
} from '@earendil-works/pi-ai';

import {
  extractPromptAndReferences,
  makeErrorImageResult,
  mergeHeaders,
  normalizeHttpError,
  parseBase64DataUrl,
  readProviderMetadata,
  resolvePixelDimensions,
  sniffImageMimeType
} from '../params.ts';

interface SdWebuiResponse {
  images?: string[];
  info?: string;
}

interface SdWebuiModelItem {
  title?: string;
  model_name?: string;
}

function sdAuthHeader(apiKey?: string): Record<string, string> {
  if (!apiKey) return {};
  if (apiKey.includes(':')) {
    return { Authorization: `Basic ${Buffer.from(apiKey, 'utf8').toString('base64')}` };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

/** Stable Diffusion WebUI / Forge / reForge 协议（/sdapi/v1/txt2img 与 img2img），单次请求不自动重试。 */
export async function generateSdWebuiImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions
): Promise<AssistantImages> {
  try {
    const { prompt, references } = extractPromptAndReferences(context);
    const meta = readProviderMetadata(options);
    const base = `${model.baseUrl.replace(/\/+$/u, '')}/`;
    const isImg2Img = references.length > 0;
    const endpoint = isImg2Img ? 'sdapi/v1/img2img' : 'sdapi/v1/txt2img';

    const payload: Record<string, unknown> = {
      prompt,
      negative_prompt: meta.negativePrompt ?? '',
      batch_size: 1,
      n_iter: 1
    };

    if (options?.aspectRatio || options?.size) {
      const { width, height } = resolvePixelDimensions(options.aspectRatio, options.size);
      payload.width = width;
      payload.height = height;
    }
    if (meta.seed !== undefined) payload.seed = meta.seed;
    if (meta.steps !== undefined) payload.steps = meta.steps;
    if (meta.cfgScale !== undefined) payload.cfg_scale = meta.cfgScale;
    if (meta.samplerName) payload.sampler_name = meta.samplerName;
    if (model.id.trim()) {
      payload.override_settings = { sd_model_checkpoint: model.id.trim() };
      payload.override_settings_restore_afterwards = true;
    }
    if (isImg2Img) {
      payload.init_images = references.map(ref => `data:${ref.mimeType};base64,${ref.data}`);
      payload.denoising_strength = meta.denoisingStrength ?? 0.65;
    }

    const response = await fetch(new URL(endpoint, base), {
      method: 'POST',
      headers: mergeHeaders(model.headers, options?.headers, {
        'Content-Type': 'application/json',
        ...sdAuthHeader(options?.apiKey)
      }),
      body: JSON.stringify(payload),
      signal: options?.signal
    });

    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(normalizeHttpError(response.status, bodyText, 'SD WebUI'));
    }

    const body = JSON.parse(bodyText) as SdWebuiResponse;
    if (!Array.isArray(body.images) || body.images.length === 0) {
      throw new Error('SD WebUI 未返回图片数据');
    }

    const output: ImagesOutputContent[] = [];
    for (const rawImage of body.images) {
      if (typeof rawImage !== 'string' || !rawImage.trim()) continue;
      const parsed = parseBase64DataUrl(rawImage);
      if (parsed) {
        output.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data });
      } else {
        const bytes = Buffer.from(rawImage, 'base64');
        output.push({ type: 'image', mimeType: sniffImageMimeType(bytes), data: rawImage });
      }
    }

    if (output.length === 0) {
      throw new Error('SD WebUI 返回结果中缺少可用图片');
    }

    return {
      api: model.api,
      provider: model.provider,
      model: model.id,
      output,
      stopReason: 'stop',
      timestamp: Date.now()
    };
  } catch (error) {
    return makeErrorImageResult(model, error, options?.signal);
  }
}

/** 探测 SD WebUI / Forge / reForge 本地模型列表（GET /sdapi/v1/sd-models）。 */
export async function discoverSdWebuiModels(
  baseUrl: string,
  options?: { apiKey?: string; headers?: Record<string, string>; signal?: AbortSignal }
): Promise<string[]> {
  const base = `${baseUrl.replace(/\/+$/u, '')}/`;
  const response = await fetch(new URL('sdapi/v1/sd-models', base), {
    method: 'GET',
    headers: mergeHeaders(undefined, options?.headers, sdAuthHeader(options?.apiKey)),
    signal: options?.signal
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(normalizeHttpError(response.status, bodyText, 'SD WebUI'));
  }
  const parsed = JSON.parse(bodyText) as SdWebuiModelItem[];
  if (!Array.isArray(parsed)) throw new Error('SD WebUI 返回的模型列表格式无效');
  return parsed.map(item => (item.model_name ?? item.title ?? '').trim()).filter(name => name.length > 0);
}

import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ImagesOutputContent
} from '@earendil-works/pi-ai';

import {
  extensionForImageMime,
  extractPromptAndReferences,
  makeErrorImageResult,
  makeTokenUsage,
  mergeHeaders,
  normalizeHttpError,
  parseBase64DataUrl,
  resolveOpenAiSize,
  sniffImageMimeType
} from '../params.ts';

interface OpenAiImageItem {
  b64_json?: string;
  url?: string;
  revised_prompt?: string;
}

interface OpenAiImagesResponse {
  data?: OpenAiImageItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

/** OpenAI 及兼容中转站图像生成协议（/images/generations 与 /images/edits），单次请求不自动重试。 */
export async function generateOpenAiImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions
): Promise<AssistantImages> {
  try {
    const { prompt, references } = extractPromptAndReferences(context);
    const base = `${model.baseUrl.replace(/\/+$/u, '')}/`;
    const size = resolveOpenAiSize(options?.aspectRatio);
    const authHeaders: Record<string, string> = options?.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {};

    let response: Response;
    if (references.length === 0) {
      const payload: Record<string, unknown> = {
        model: model.id,
        prompt,
        n: 1,
        ...(size ? { size } : {}),
        // gpt-image-* 默认直接返回 b64_json 且部分网关不接受 response_format 字段。
        ...(!/^gpt-image-/iu.test(model.id) ? { response_format: 'b64_json' } : {})
      };
      response = await fetch(new URL('images/generations', base), {
        method: 'POST',
        headers: mergeHeaders(model.headers, options?.headers, {
          'Content-Type': 'application/json',
          ...authHeaders
        }),
        body: JSON.stringify(payload),
        signal: options?.signal
      });
    } else {
      const form = new FormData();
      form.append('model', model.id);
      form.append('prompt', prompt);
      form.append('n', '1');
      if (size) form.append('size', size);
      if (!/^gpt-image-/iu.test(model.id)) form.append('response_format', 'b64_json');
      const fieldName = references.length === 1 ? 'image' : 'image[]';
      references.forEach((reference, index) => {
        const bytes = Buffer.from(reference.data, 'base64');
        const ext = extensionForImageMime(reference.mimeType);
        form.append(fieldName, new Blob([bytes], { type: reference.mimeType }), `reference-${index + 1}${ext}`);
      });
      response = await fetch(new URL('images/edits', base), {
        method: 'POST',
        headers: mergeHeaders(model.headers, options?.headers, authHeaders),
        body: form,
        signal: options?.signal
      });
    }

    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(normalizeHttpError(response.status, bodyText, 'OpenAI 图像接口'));
    }

    const body = JSON.parse(bodyText) as OpenAiImagesResponse;
    if (!Array.isArray(body.data) || body.data.length === 0) {
      throw new Error('OpenAI 图像接口未返回图片数据');
    }

    const output: ImagesOutputContent[] = [];
    for (const item of body.data) {
      if (typeof item.revised_prompt === 'string' && item.revised_prompt.trim()) {
        output.push({ type: 'text', text: item.revised_prompt.trim() });
      }
      if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
        const parsed = parseBase64DataUrl(item.b64_json);
        if (parsed) {
          output.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data });
        } else {
          const bytes = Buffer.from(item.b64_json, 'base64');
          output.push({ type: 'image', mimeType: sniffImageMimeType(bytes), data: item.b64_json });
        }
        continue;
      }
      if (typeof item.url === 'string' && item.url.trim()) {
        const imageResponse = await fetch(item.url, { signal: options?.signal });
        if (!imageResponse.ok) {
          throw new Error(`拉取生成图片失败（HTTP ${imageResponse.status}）`);
        }
        const bytes = new Uint8Array(await imageResponse.arrayBuffer());
        const headerMime = imageResponse.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        const mimeType = sniffImageMimeType(bytes, headerMime || 'image/png');
        output.push({ type: 'image', mimeType, data: Buffer.from(bytes).toString('base64') });
      }
    }

    if (!output.some(part => part.type === 'image')) {
      throw new Error('OpenAI 图像接口返回结果中缺少可用图片');
    }

    const usage =
      body.usage &&
      (typeof body.usage.input_tokens === 'number' ||
        typeof body.usage.output_tokens === 'number' ||
        typeof body.usage.total_tokens === 'number')
        ? makeTokenUsage(body.usage.input_tokens ?? 0, body.usage.output_tokens ?? 0, body.usage.total_tokens)
        : undefined;

    return {
      api: model.api,
      provider: model.provider,
      model: model.id,
      output,
      ...(usage ? { usage } : {}),
      stopReason: 'stop',
      timestamp: Date.now()
    };
  } catch (error) {
    return makeErrorImageResult(model, error, options?.signal);
  }
}

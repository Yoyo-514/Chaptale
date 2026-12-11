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
  makeTokenUsage,
  mergeHeaders,
  normalizeHttpError,
  sniffImageMimeType
} from '../params.ts';

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

/** Google Gemini 原生 generateContent 图像生成协议，单次请求不自动重试。 */
export async function generateGoogleGeminiImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions
): Promise<AssistantImages> {
  try {
    const { prompt, references } = extractPromptAndReferences(context);
    const base = `${model.baseUrl.replace(/\/+$/u, '')}/`;
    const modelPath = model.id.startsWith('models/') ? model.id : `models/${encodeURIComponent(model.id)}`;
    const url = new URL(`${modelPath}:generateContent`, base);

    const parts: Array<Record<string, unknown>> = [{ text: prompt }];
    for (const reference of references) {
      parts.push({
        inlineData: {
          mimeType: reference.mimeType,
          data: reference.data
        }
      });
    }

    const imageConfig: Record<string, string> = {};
    if (options?.aspectRatio) imageConfig.aspectRatio = options.aspectRatio;
    if (options?.size) imageConfig.imageSize = options.size;

    const payload = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {})
      }
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: mergeHeaders(model.headers, options?.headers, {
        'Content-Type': 'application/json',
        ...(options?.apiKey ? { 'x-goog-api-key': options.apiKey } : {})
      }),
      body: JSON.stringify(payload),
      signal: options?.signal
    });

    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(normalizeHttpError(response.status, bodyText, 'Google Gemini 图像接口'));
    }

    const body = JSON.parse(bodyText) as GeminiResponse;
    if (body.promptFeedback?.blockReason) {
      const reason = body.promptFeedback.blockReasonMessage || body.promptFeedback.blockReason;
      throw new Error(`Google Gemini 拒绝了该生图请求：${reason}`);
    }

    const candidate = body.candidates?.[0];
    const responseParts = candidate?.content?.parts ?? [];
    const output: ImagesOutputContent[] = [];

    for (const part of responseParts) {
      if (typeof part.text === 'string' && part.text.trim()) {
        output.push({ type: 'text', text: part.text.trim() });
      }
      const inline = part.inlineData ?? part.inline_data;
      const data = inline?.data;
      if (typeof data === 'string' && data.length > 0) {
        const providedMime = (part.inlineData?.mimeType ?? part.inline_data?.mime_type)
          ?.split(';')[0]
          ?.trim()
          .toLowerCase();
        const bytes = Buffer.from(data, 'base64');
        output.push({
          type: 'image',
          mimeType: providedMime || sniffImageMimeType(bytes),
          data
        });
      }
    }

    if (!output.some(part => part.type === 'image')) {
      const finish = candidate?.finishReason ? `（finishReason: ${candidate.finishReason}）` : '';
      throw new Error(`Google Gemini 未返回图像数据${finish}`);
    }

    const usage = body.usageMetadata
      ? makeTokenUsage(
          body.usageMetadata.promptTokenCount ?? 0,
          body.usageMetadata.candidatesTokenCount ?? 0,
          body.usageMetadata.totalTokenCount
        )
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

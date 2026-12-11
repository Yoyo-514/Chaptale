import type {
  AssistantImages,
  ImageApi,
  ImageContent,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ProviderHeaders,
  Usage
} from '@earendil-works/pi-ai';

import type { ImageGenerationUsage } from '@chaptale/creation/contracts';

import type { ImageAspectRatio, ImageResolutionSize } from '../protocol/index.ts';

/** 通过 pi ImagesOptions.metadata 透传给自定义生图协议的可选扩展参数。 */
export interface ImageProviderCallMetadata {
  negativePrompt?: string;
  seed?: number;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  denoisingStrength?: number;
  comfyWorkflowJson?: string;
  /** 仅用于测试或自定义轮询间隔（毫秒）。 */
  comfyPollIntervalMs?: number;
}

const dimensionsBySize: Record<ImageResolutionSize, Record<ImageAspectRatio, { width: number; height: number }>> = {
  '1K': {
    '1:1': { width: 1024, height: 1024 },
    '3:4': { width: 896, height: 1152 },
    '4:3': { width: 1152, height: 896 },
    '2:3': { width: 832, height: 1216 },
    '3:2': { width: 1216, height: 832 },
    '9:16': { width: 768, height: 1344 },
    '16:9': { width: 1344, height: 768 }
  },
  '2K': {
    '1:1': { width: 2048, height: 2048 },
    '3:4': { width: 1536, height: 2048 },
    '4:3': { width: 2048, height: 1536 },
    '2:3': { width: 1408, height: 2112 },
    '3:2': { width: 2112, height: 1408 },
    '9:16': { width: 1152, height: 2048 },
    '16:9': { width: 2048, height: 1152 }
  },
  '4K': {
    '1:1': { width: 4096, height: 4096 },
    '3:4': { width: 3072, height: 4096 },
    '4:3': { width: 4096, height: 3072 },
    '2:3': { width: 2816, height: 4224 },
    '3:2': { width: 4224, height: 2816 },
    '9:16': { width: 2304, height: 4096 },
    '16:9': { width: 4096, height: 2304 }
  }
};

/** 将通用比例与清晰度档位映射为 64 像素对齐的宽高（适配 SDXL / Flux / ComfyUI）。 */
export function resolvePixelDimensions(aspectRatio?: string, size?: string): { width: number; height: number } {
  const effectiveSize: ImageResolutionSize = size === '1K' || size === '2K' || size === '4K' ? size : '1K';
  const table = dimensionsBySize[effectiveSize];
  if (aspectRatio && aspectRatio in table) {
    return table[aspectRatio as ImageAspectRatio];
  }
  return table['1:1'];
}

/** 将通用比例映射为 OpenAI /images 协议常见尺寸字符串；未指定比例时交由上游默认。 */
export function resolveOpenAiSize(aspectRatio?: string): string | undefined {
  switch (aspectRatio) {
    case '1:1':
      return '1024x1024';
    case '3:4':
    case '2:3':
    case '9:16':
      return '1024x1536';
    case '4:3':
    case '3:2':
    case '16:9':
      return '1536x1024';
    default:
      return undefined;
  }
}

export function extractPromptAndReferences(context: ImagesContext): {
  prompt: string;
  references: ImageContent[];
} {
  const promptParts: string[] = [];
  const references: ImageContent[] = [];
  for (const item of context.input) {
    if (item.type === 'text') promptParts.push(item.text);
    else references.push(item);
  }
  const prompt = promptParts.join('\n\n').trim();
  if (!prompt) throw new Error('图像生成需要非空提示词');
  return { prompt, references };
}

export function readProviderMetadata(options?: ImagesOptions): ImageProviderCallMetadata {
  const raw = options?.metadata;
  if (!raw || typeof raw !== 'object') return {};
  return {
    ...(typeof raw.negativePrompt === 'string' && raw.negativePrompt.trim()
      ? { negativePrompt: raw.negativePrompt.trim() }
      : {}),
    ...(typeof raw.seed === 'number' && Number.isInteger(raw.seed) ? { seed: raw.seed } : {}),
    ...(typeof raw.steps === 'number' && Number.isInteger(raw.steps) && raw.steps > 0 ? { steps: raw.steps } : {}),
    ...(typeof raw.cfgScale === 'number' && Number.isFinite(raw.cfgScale) && raw.cfgScale > 0
      ? { cfgScale: raw.cfgScale }
      : {}),
    ...(typeof raw.samplerName === 'string' && raw.samplerName.trim() ? { samplerName: raw.samplerName.trim() } : {}),
    ...(typeof raw.denoisingStrength === 'number' &&
    Number.isFinite(raw.denoisingStrength) &&
    raw.denoisingStrength >= 0 &&
    raw.denoisingStrength <= 1
      ? { denoisingStrength: raw.denoisingStrength }
      : {}),
    ...(typeof raw.comfyWorkflowJson === 'string' ? { comfyWorkflowJson: raw.comfyWorkflowJson } : {}),
    ...(typeof raw.comfyPollIntervalMs === 'number' && raw.comfyPollIntervalMs > 0
      ? { comfyPollIntervalMs: raw.comfyPollIntervalMs }
      : {})
  };
}

/** 按文件头魔数识别常见位图 MIME；无法识别时退回提供的 fallback。 */
export function sniffImageMimeType(bytes: Uint8Array, fallback = 'image/png'): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return fallback;
}

const mimeToExt: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp'
};

export function extensionForImageMime(mimeType: string): string {
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mimeToExt[normalized] ?? '.png';
}

/** 解析 data URL（如 `data:image/png;base64,...`），非 data URL 返回 null。 */
export function parseBase64DataUrl(value: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,\s]+);base64,(.+)$/su.exec(value.trim());
  if (!match) return null;
  return { mimeType: match[1]!.toLowerCase(), data: match[2]! };
}

/** 合并模型默认头与单次调用自定义头；按 pi ProviderHeaders 约定，null 值移除同名默认头。 */
export function mergeHeaders(
  modelHeaders?: ProviderHeaders,
  optionHeaders?: ProviderHeaders,
  extra?: ProviderHeaders
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of [modelHeaders, optionHeaders, extra]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/** 归一化上游 HTTP 报错信息，提取常见 JSON error/detail 字段，便于作者排查参数或鉴权错误。 */
export function normalizeHttpError(status: number, bodyText: string, providerLabel: string): string {
  const trimmed = bodyText.trim();
  let detail = '';
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nestedError = parsed.error;
      if (typeof nestedError === 'string' && nestedError.trim()) {
        detail = nestedError.trim();
      } else if (nestedError && typeof nestedError === 'object') {
        const message = (nestedError as { message?: unknown }).message;
        if (typeof message === 'string' && message.trim()) detail = message.trim();
      } else if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
        detail = parsed.detail.trim();
      } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
        detail = parsed.message.trim();
      }
    } catch {
      detail = trimmed;
    }
  }
  const clipped = detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
  return clipped
    ? `${providerLabel} 返回错误（HTTP ${status}）：${clipped}`
    : `${providerLabel} 返回错误（HTTP ${status}）`;
}

export function makeTokenUsage(input: number, output: number, total?: number): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: total ?? input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
}

export function summarizeImageUsage(usage?: Usage): ImageGenerationUsage | null {
  if (!usage) return null;
  const summary: ImageGenerationUsage = {};
  if (usage.input > 0) summary.inputTokens = usage.input;
  if (usage.output > 0) summary.outputTokens = usage.output;
  if (usage.totalTokens > 0) summary.totalTokens = usage.totalTokens;
  if (usage.cost.total > 0) summary.cost = usage.cost.total;
  return Object.keys(summary).length > 0 ? summary : null;
}

export function makeErrorImageResult(
  model: ImageModel<ImageApi>,
  error: unknown,
  signal?: AbortSignal
): AssistantImages {
  return {
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: signal?.aborted ? 'aborted' : 'error',
    errorMessage: signal?.aborted ? '图像生成已取消' : error instanceof Error ? error.message : String(error),
    timestamp: Date.now()
  };
}

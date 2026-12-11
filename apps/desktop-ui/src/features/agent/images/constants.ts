import {
  comfyUiPlaceholders,
  imageAspectRatios,
  imageResolutionSizes,
  type ImageAspectRatio,
  type ImageGenerationApi,
  type ImageGenerationDefaults,
  type ImageGenerationSettingsSave,
  type ImageGenerationSettingsView,
  type ImageProfileSave,
  type ImageProfileView,
  type ImageResolutionSize
} from '@chaptale/agent-host/protocol';
import type { ImageGenerationRecordInput } from '@chaptale/creation/contracts';
import { formatIllustration } from '@chaptale/creation/text';

export interface ImageApiDescriptor {
  value: ImageGenerationApi;
  label: string;
  shortLabel: string;
  defaultBaseUrl: string;
  baseUrlPlaceholder: string;
  modelPlaceholder: string;
  requiresModel: boolean;
  requiresWorkflow: boolean;
  localByDefault: boolean;
  supportsModelDiscovery: boolean;
  defaultSupportsReferences: boolean;
  endpointHint: string;
}

export const imageApiOptions: readonly ImageApiDescriptor[] = [
  {
    value: 'openai-images',
    label: 'OpenAI Images（兼容接口）',
    shortLabel: 'OpenAI Images',
    defaultBaseUrl: 'https://api.openai.com/v1',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    modelPlaceholder: '例如 gpt-image-1 / dall-e-3',
    requiresModel: true,
    requiresWorkflow: false,
    localByDefault: false,
    supportsModelDiscovery: false,
    defaultSupportsReferences: true,
    endpointHint: '请求发往 /images/generations（带参考图时走 /images/edits）。'
  },
  {
    value: 'google-gemini-images',
    label: 'Google Gemini Images',
    shortLabel: 'Gemini Images',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
    modelPlaceholder: '例如 gemini-2.5-flash-image',
    requiresModel: true,
    requiresWorkflow: false,
    localByDefault: false,
    supportsModelDiscovery: false,
    defaultSupportsReferences: true,
    endpointHint: '使用原生 generateContent 图像输出接口，支持多图参考与画幅档位。'
  },
  {
    value: 'openrouter-chat-images',
    label: 'OpenRouter（Chat 模态生图）',
    shortLabel: 'OpenRouter Chat',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    baseUrlPlaceholder: 'https://openrouter.ai/api/v1',
    modelPlaceholder: '例如 google/gemini-2.5-flash-image-preview',
    requiresModel: true,
    requiresWorkflow: false,
    localByDefault: false,
    supportsModelDiscovery: false,
    defaultSupportsReferences: true,
    endpointHint: '通过 /chat/completions 的 modalities=["image","text"] 出图，适合多模态模型。'
  },
  {
    value: 'openrouter-images',
    label: 'OpenRouter（Images 端点）',
    shortLabel: 'OpenRouter Images',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    baseUrlPlaceholder: 'https://openrouter.ai/api/v1',
    modelPlaceholder: '例如 black-forest-labs/flux.2-pro',
    requiresModel: true,
    requiresWorkflow: false,
    localByDefault: false,
    supportsModelDiscovery: false,
    defaultSupportsReferences: false,
    endpointHint: '使用 OpenRouter 标准 /images/generations 端点。'
  },
  {
    value: 'sd-webui',
    label: 'Stable Diffusion WebUI（本地）',
    shortLabel: 'SD WebUI',
    defaultBaseUrl: 'http://127.0.0.1:7860',
    baseUrlPlaceholder: 'http://127.0.0.1:7860',
    modelPlaceholder: '点击“拉取模型”或输入 Checkpoint 名称',
    requiresModel: true,
    requiresWorkflow: false,
    localByDefault: true,
    supportsModelDiscovery: true,
    defaultSupportsReferences: true,
    endpointHint: '兼容 Automatic1111 / Forge 的 /sdapi/v1 接口，启动时请开启 --api。'
  },
  {
    value: 'comfyui',
    label: 'ComfyUI（本地工作流）',
    shortLabel: 'ComfyUI',
    defaultBaseUrl: 'http://127.0.0.1:8188',
    baseUrlPlaceholder: 'http://127.0.0.1:8188',
    modelPlaceholder: '可选，用于溯源记录的备注名称',
    requiresModel: false,
    requiresWorkflow: true,
    localByDefault: true,
    supportsModelDiscovery: false,
    defaultSupportsReferences: false,
    endpointHint: '粘贴 ComfyUI 导出的 API 格式工作流 JSON，并填入 {{prompt}} 等占位符。'
  }
];

export const aspectRatioOptions: readonly { value: ImageAspectRatio; label: string }[] = imageAspectRatios.map(
  value => ({
    value,
    label:
      value === '1:1' ? '1:1（方形）' : value === '16:9' ? '16:9（横屏）' : value === '9:16' ? '9:16（竖屏）' : value
  })
);

export const resolutionSizeOptions: readonly { value: ImageResolutionSize; label: string }[] = imageResolutionSizes.map(
  value => ({
    value,
    label: value
  })
);

export const comfyPlaceholderList = comfyUiPlaceholders;

export function getImageApiDescriptor(api: string): ImageApiDescriptor {
  return imageApiOptions.find(item => item.value === api) ?? imageApiOptions[0]!;
}

export function formatImageProviderLabel(provider: string): string {
  const matched = imageApiOptions.find(item => item.value === provider);
  return matched ? matched.shortLabel : provider;
}

/** 构造纯 JSON 的默认参数快照，过滤空字符串与未填数值，避免 IPC 克隆 Proxy 或触发校验失败。 */
export function toPlainImageDefaults(defaults?: ImageGenerationDefaults): ImageGenerationDefaults | undefined {
  if (!defaults) return undefined;
  const result: ImageGenerationDefaults = {};
  if (defaults.aspectRatio) result.aspectRatio = defaults.aspectRatio;
  if (defaults.size) result.size = defaults.size;
  if (defaults.negativePrompt?.trim()) result.negativePrompt = defaults.negativePrompt.trim();
  if (typeof defaults.steps === 'number' && Number.isFinite(defaults.steps)) result.steps = defaults.steps;
  if (typeof defaults.cfgScale === 'number' && Number.isFinite(defaults.cfgScale)) result.cfgScale = defaults.cfgScale;
  if (defaults.samplerName?.trim()) result.samplerName = defaults.samplerName.trim();
  if (typeof defaults.denoisingStrength === 'number' && Number.isFinite(defaults.denoisingStrength)) {
    result.denoisingStrength = defaults.denoisingStrength;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 把只读视图档案转换为可提交保存的纯 JSON 结构（默认沿用宿主已存密钥）。 */
export function profileViewToSave(profile: ImageProfileView): ImageProfileSave {
  const defaults = toPlainImageDefaults(profile.defaults);
  const headers = profile.headers ? { ...profile.headers } : undefined;
  return {
    id: profile.id,
    name: profile.name,
    api: profile.api,
    baseUrl: profile.baseUrl,
    model: profile.model,
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(profile.supportsReferenceImages !== undefined
      ? { supportsReferenceImages: profile.supportsReferenceImages }
      : {}),
    ...(defaults ? { defaults } : {}),
    ...(profile.comfyWorkflowJson !== undefined ? { comfyWorkflowJson: profile.comfyWorkflowJson } : {})
  };
}

/** 从现有设置视图生成用于提交的纯 JSON 快照。 */
export function settingsViewToSave(settings: ImageGenerationSettingsView): ImageGenerationSettingsSave {
  return {
    allowAgent: settings.allowAgent,
    defaultProfileId: settings.defaultProfileId,
    profiles: settings.profiles.map(profileViewToSave)
  };
}

/** 把溯源记录格式化为简短易读的元信息项数组，供对话卡片、画廊与预览面板复用。 */
export function formatGenerationMetaTags(generation: ImageGenerationRecordInput): string[] {
  const tags: string[] = [];
  const label = generation.params?.profileName || generation.model || formatImageProviderLabel(generation.provider);
  if (label) tags.push(label);
  if (generation.aspectRatio) tags.push(generation.aspectRatio);
  if (generation.size) tags.push(generation.size);
  if (generation.params?.seed !== undefined) tags.push(`Seed ${generation.params.seed}`);
  return tags;
}

/** 从 MIME 类型推导标准图片扩展名，确保归档文件名合法且被资料树识别为图片。 */
export function extensionForImageMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return '.jpg';
  if (normalized.includes('webp')) return '.webp';
  if (normalized.includes('gif')) return '.gif';
  return '.png';
}

export function truncatePrompt(prompt: string, maxLength = 36): string {
  const collapsed = prompt.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

/** 构造正文 Markdown 插图语法 `![说明](entry:<id>)`，与编辑器插图逻辑保持一致。 */
export function formatIllustrationSnippet(entryId: string, label: string): string {
  const caption = label
    .replace(/\.[^.]+$/, '')
    .replace(/[\]\r\n]/g, '')
    .trim();
  return formatIllustration({ caption: caption || '插图', entryId });
}

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  imageAspectRatios,
  imageGenerationApis,
  imageResolutionSizes,
  type ImageAspectRatio,
  type ImageGenerationApi,
  type ImageGenerationDefaults,
  type ImageGenerationSettingsSave,
  type ImageGenerationSettingsView,
  type ImageProfileSave,
  type ImageProfileView,
  type ImageResolutionSize
} from '../protocol/index.ts';
import { httpUrl } from '../runtime/model-configuration.ts';

/** 磁盘上保存的完整生图档案（包含可选明文 apiKey，仅宿主持有）。 */
export interface StoredImageProfile extends Omit<ImageProfileView, 'hasApiKey'> {
  apiKey?: string;
}

export interface StoredImageGenerationSettings {
  allowAgent: boolean;
  defaultProfileId: string | null;
  profiles: StoredImageProfile[];
}

const validApis = new Set<string>(imageGenerationApis);
const validAspectRatios = new Set<string>(imageAspectRatios);
const validSizes = new Set<string>(imageResolutionSizes);

const emptySettings: StoredImageGenerationSettings = {
  allowAgent: false,
  defaultProfileId: null,
  profiles: []
};

/** 遍历 JSON AST，检测工作流中是否存在指定的字符串占位符。 */
export function containsPlaceholder(value: unknown, token: string): boolean {
  if (typeof value === 'string') return value.includes(token);
  if (Array.isArray(value)) return value.some(item => containsPlaceholder(item, token));
  if (value && typeof value === 'object') {
    return Object.values(value).some(item => containsPlaceholder(item, token));
  }
  return false;
}

/** 校验 ComfyUI API 格式工作流 JSON：必须为非空对象且包含 {{prompt}} 占位符。 */
export function validateComfyWorkflowJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`ComfyUI 工作流 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ComfyUI 工作流必须为导出的 API 格式 JSON 对象');
  }
  if (Object.keys(parsed).length === 0) {
    throw new Error('ComfyUI 工作流不能为空对象');
  }
  if (!containsPlaceholder(parsed, '{{prompt}}')) {
    throw new Error('ComfyUI 工作流模板必须至少包含 {{prompt}} 占位符');
  }
  return parsed as Record<string, unknown>;
}

function normalizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) throw new Error('自定义请求头名称不能为空');
    normalized[trimmedKey] = String(value);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeDefaults(defaults?: ImageGenerationDefaults): ImageGenerationDefaults | undefined {
  if (!defaults) return undefined;
  const result: ImageGenerationDefaults = {};
  if (defaults.aspectRatio !== undefined) {
    if (!validAspectRatios.has(defaults.aspectRatio)) throw new Error(`不支持的画幅比例：${defaults.aspectRatio}`);
    result.aspectRatio = defaults.aspectRatio as ImageAspectRatio;
  }
  if (defaults.size !== undefined) {
    if (!validSizes.has(defaults.size)) throw new Error(`不支持的清晰度档位：${defaults.size}`);
    result.size = defaults.size as ImageResolutionSize;
  }
  if (defaults.negativePrompt !== undefined) {
    const trimmed = defaults.negativePrompt.trim();
    if (trimmed) result.negativePrompt = trimmed;
  }
  if (defaults.steps !== undefined) {
    if (!Number.isInteger(defaults.steps) || defaults.steps <= 0) throw new Error('采样步数必须为正整数');
    result.steps = defaults.steps;
  }
  if (defaults.cfgScale !== undefined) {
    if (!Number.isFinite(defaults.cfgScale) || defaults.cfgScale <= 0) throw new Error('CFG 引导系数必须为正数');
    result.cfgScale = defaults.cfgScale;
  }
  if (defaults.samplerName !== undefined) {
    const trimmed = defaults.samplerName.trim();
    if (trimmed) result.samplerName = trimmed;
  }
  if (defaults.denoisingStrength !== undefined) {
    if (
      !Number.isFinite(defaults.denoisingStrength) ||
      defaults.denoisingStrength < 0 ||
      defaults.denoisingStrength > 1
    ) {
      throw new Error('重绘幅度必须在 0 到 1 之间');
    }
    result.denoisingStrength = defaults.denoisingStrength;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toProfileView(profile: StoredImageProfile): ImageProfileView {
  const { apiKey, ...rest } = profile;
  return { ...rest, hasApiKey: apiKey !== undefined };
}

function toSettingsView(settings: StoredImageGenerationSettings): ImageGenerationSettingsView {
  return {
    allowAgent: settings.allowAgent,
    defaultProfileId: settings.defaultProfileId,
    profiles: settings.profiles.map(toProfileView)
  };
}

/** 校验并归一化单个生图档案；省略 apiKey 且未要求清空时沿用已存密钥。测试连接模式允许尚未填写名称或待发现的模型名。 */
export function normalizeImageProfile(
  input: ImageProfileSave,
  savedKey?: string,
  mode: 'save' | 'test' = 'save'
): StoredImageProfile {
  const id = input.id.trim() || (mode === 'test' ? 'draft' : '');
  if (!id) throw new Error('生图档案标识不能为空');
  const name = input.name.trim() || (mode === 'test' ? '临时测试' : '');
  if (!name) throw new Error('生图档案名称不能为空');
  if (!validApis.has(input.api)) throw new Error(`不支持的生图协议：${String(input.api)}`);
  const api = input.api as ImageGenerationApi;
  httpUrl(input.baseUrl);
  const baseUrl = input.baseUrl.trim();
  const model = input.model.trim();
  const requireModel = mode === 'save' ? api !== 'comfyui' : api === 'google-gemini-images';
  if (requireModel && !model) throw new Error('模型名称不能为空');
  let comfyWorkflowJson: string | undefined;
  if (api === 'comfyui') {
    const rawWorkflow = input.comfyWorkflowJson?.trim() ?? '';
    if (mode === 'save') {
      if (!rawWorkflow) throw new Error('ComfyUI 档案必须提供 API 格式工作流 JSON');
      validateComfyWorkflowJson(rawWorkflow);
    }
    if (rawWorkflow) comfyWorkflowJson = rawWorkflow;
  }
  if (!input.clearApiKey && input.apiKey !== undefined && !input.apiKey.trim()) {
    throw new Error('API 密钥必须为非空文本');
  }
  const apiKey = input.clearApiKey ? undefined : (input.apiKey?.trim() ?? savedKey);
  const headers = normalizeHeaders(input.headers);
  const defaults = normalizeDefaults(input.defaults);
  return {
    id,
    name,
    api,
    baseUrl,
    model: model || (api === 'comfyui' ? name : ''),
    ...(headers ? { headers } : {}),
    ...(input.supportsReferenceImages !== undefined
      ? { supportsReferenceImages: Boolean(input.supportsReferenceImages) }
      : {}),
    ...(defaults ? { defaults } : {}),
    ...(comfyWorkflowJson !== undefined ? { comfyWorkflowJson } : {}),
    ...(apiKey !== undefined ? { apiKey } : {})
  };
}

function normalizeSettings(
  input: ImageGenerationSettingsSave,
  existing: StoredImageGenerationSettings
): StoredImageGenerationSettings {
  const existingKeys = new Map(existing.profiles.map(profile => [profile.id, profile.apiKey]));
  const seenIds = new Set<string>();
  const profiles: StoredImageProfile[] = [];
  for (const profileInput of input.profiles) {
    const normalized = normalizeImageProfile(profileInput, existingKeys.get(profileInput.id.trim()));
    if (seenIds.has(normalized.id)) throw new Error(`存在重复的生图档案标识：${normalized.id}`);
    seenIds.add(normalized.id);
    profiles.push(normalized);
  }
  let defaultProfileId: string | null = input.defaultProfileId?.trim() || null;
  if (defaultProfileId !== null && !seenIds.has(defaultProfileId)) {
    throw new Error('默认生图档案不存在');
  }
  if (profiles.length === 0) defaultProfileId = null;
  return {
    allowAgent: Boolean(input.allowAgent),
    defaultProfileId,
    profiles
  };
}

/** 图像生成配置保存在应用配置目录的 image-generation.json，与 models.json、embedding.json 同级，不进作品备份。 */
export class ImageGenerationConfiguration {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(directory: string) {
    this.file = join(directory, 'image-generation.json');
  }

  async settings(): Promise<StoredImageGenerationSettings> {
    await this.queue;
    return this.read();
  }

  async view(): Promise<ImageGenerationSettingsView> {
    return toSettingsView(await this.settings());
  }

  /** 解析单个待测档案（未保存时也可继承已有档案的密钥，并允许 SD WebUI 拉取模型前模型名留空）。 */
  async resolveProfile(input: ImageProfileSave, existingProfileId?: string): Promise<StoredImageProfile> {
    const current = await this.settings();
    const lookupId = (existingProfileId ?? input.id).trim();
    const savedKey = current.profiles.find(profile => profile.id === lookupId)?.apiKey;
    return normalizeImageProfile(input, savedKey, 'test');
  }

  save(input: ImageGenerationSettingsSave): Promise<ImageGenerationSettingsView> {
    const operation = this.queue.then(async () => {
      const existing = await this.read();
      const next = normalizeSettings(input, existing);
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      await rename(temporary, this.file);
      return toSettingsView(next);
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private async read(): Promise<StoredImageGenerationSettings> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<StoredImageGenerationSettings>;
      return {
        allowAgent: Boolean(raw.allowAgent),
        defaultProfileId: typeof raw.defaultProfileId === 'string' ? raw.defaultProfileId : null,
        profiles: Array.isArray(raw.profiles) ? (raw.profiles as StoredImageProfile[]) : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...emptySettings, profiles: [] };
      throw error;
    }
  }
}

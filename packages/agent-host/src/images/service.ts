import type { ImagesContext, ImagesOptions, Usage } from '@earendil-works/pi-ai';
import { extname } from 'node:path';

import type { CreationApplication } from '@chaptale/creation/application';
import type { Entry, ImageGenerationExtraParams, ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import {
  imageAspectRatios,
  imageResolutionSizes,
  type ImageAspectRatio,
  type ImageGenerationReferenceInput,
  type ImageGenerationSettingsSave,
  type ImageGenerationSettingsView,
  type ImageResolutionSize,
  type ManualImageGenerationInput,
  type SaveGeneratedImageInput,
  type StagedGeneratedImage,
  type TestImageProfileInput,
  type TestImageProfileResult
} from '../protocol/index.ts';
import { ImageGenerationConfiguration, type StoredImageProfile } from './config.ts';
import { extensionForImageMime, sniffImageMimeType, summarizeImageUsage } from './params.ts';
import { dispatchImageGeneration, testImageProfileConnection } from './providers/index.ts';
import { resolveImageReferences } from './references.ts';
import { ImageStagingStore } from './staging.ts';

export interface RunImageGenerationInput {
  workId?: string;
  profileId?: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: ImageAspectRatio;
  size?: ImageResolutionSize;
  seed?: number;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  denoisingStrength?: number;
  references?: ImageGenerationReferenceInput[];
  source: 'agent' | 'manual';
  sourceSessionId?: string | null;
  signal?: AbortSignal;
  locateAttachment?: (
    sessionId: string,
    attachmentId: string
  ) => Promise<{ path: string; name: string; mimeType: string }>;
}

export interface GeneratedImageArtifact {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface RunImageGenerationResult {
  images: GeneratedImageArtifact[];
  texts: string[];
  usage?: Usage;
  generation: ImageGenerationRecordInput;
}

export interface ResolvedSessionImageSource {
  path: string;
  generation: ImageGenerationRecordInput;
  markArchived: (entryId: string) => Promise<void>;
}

export interface ImageGenerationServiceOptions {
  config: ImageGenerationConfiguration;
  staging: ImageStagingStore;
  creation?: CreationApplication;
  onSettingsChanged?: (settings: ImageGenerationSettingsView) => void;
  onStagedChanged?: (workId: string) => void;
  /** 仅用于测试覆盖 ComfyUI 轮询间隔（毫秒）。 */
  comfyPollIntervalMs?: number;
}

const validAspectRatios = new Set<string>(imageAspectRatios);
const validSizes = new Set<string>(imageResolutionSizes);

function formatCompactTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function buildGeneratedFileName(timestamp: number, index: number, total: number, mimeType: string): string {
  const ext = extensionForImageMime(mimeType);
  const stamp = formatCompactTimestamp(timestamp);
  return total > 1 ? `image-${stamp}-${index + 1}${ext}` : `image-${stamp}${ext}`;
}

function resolveTargetProfile(
  profiles: readonly StoredImageProfile[],
  defaultProfileId: string | null,
  requestedProfileId?: string
): StoredImageProfile {
  const requested = requestedProfileId?.trim();
  if (requested) {
    const found = profiles.find(profile => profile.id === requested);
    if (!found) throw new Error(`指定的生图档案不存在：${requested}`);
    return found;
  }
  if (defaultProfileId) {
    const found = profiles.find(profile => profile.id === defaultProfileId);
    if (found) return found;
  }
  if (profiles.length > 0) return profiles[0]!;
  throw new Error('尚未配置图像生成服务，请先在设置中添加生图档案');
}

function assertOptionalGenerationBounds(input: {
  aspectRatio?: ImageAspectRatio;
  size?: ImageResolutionSize;
  seed?: number;
  steps?: number;
  cfgScale?: number;
  denoisingStrength?: number;
}): void {
  if (input.aspectRatio !== undefined && !validAspectRatios.has(input.aspectRatio)) {
    throw new Error(`不支持的画幅比例：${String(input.aspectRatio)}`);
  }
  if (input.size !== undefined && !validSizes.has(input.size)) {
    throw new Error(`不支持的清晰度档位：${String(input.size)}`);
  }
  if (input.seed !== undefined && !Number.isInteger(input.seed)) {
    throw new Error('随机种子必须为整数');
  }
  if (input.steps !== undefined && (!Number.isInteger(input.steps) || input.steps <= 0)) {
    throw new Error('采样步数必须为正整数');
  }
  if (input.cfgScale !== undefined && (!Number.isFinite(input.cfgScale) || input.cfgScale <= 0)) {
    throw new Error('CFG 引导系数必须为正数');
  }
  if (
    input.denoisingStrength !== undefined &&
    (!Number.isFinite(input.denoisingStrength) || input.denoisingStrength < 0 || input.denoisingStrength > 1)
  ) {
    throw new Error('重绘幅度必须在 0 到 1 之间');
  }
}

/**
 * 宿主图像生成门面：协调生图配置、pi-ai 统一协议调度、参考图解析、手动暂存区与归档入库。
 */
export class HostImageGenerationService {
  readonly config: ImageGenerationConfiguration;
  readonly staging: ImageStagingStore;
  private readonly creation?: CreationApplication;
  private readonly onSettingsChanged?: (settings: ImageGenerationSettingsView) => void;
  private readonly onStagedChanged?: (workId: string) => void;
  private readonly comfyPollIntervalMs?: number;
  private readonly activeManual = new Map<string, { workId: string; controller: AbortController }>();

  constructor(options: ImageGenerationServiceOptions) {
    this.config = options.config;
    this.staging = options.staging;
    this.creation = options.creation;
    this.onSettingsChanged = options.onSettingsChanged;
    this.onStagedChanged = options.onStagedChanged;
    this.comfyPollIntervalMs = options.comfyPollIntervalMs;
  }

  getSettings(): Promise<ImageGenerationSettingsView> {
    return this.config.view();
  }

  async saveSettings(input: ImageGenerationSettingsSave): Promise<ImageGenerationSettingsView> {
    const view = await this.config.save(input);
    this.onSettingsChanged?.(view);
    return view;
  }

  async testProfile(input: TestImageProfileInput, signal?: AbortSignal): Promise<TestImageProfileResult> {
    const profile = await this.config.resolveProfile(input.profile, input.existingProfileId);
    return testImageProfileConnection(profile, signal);
  }

  /** Agent 工具与手动生图面板共用的单次生图管线（强制 maxRetries: 0，绝不自动重试计费接口）。 */
  async generate(input: RunImageGenerationInput): Promise<RunImageGenerationResult> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error('提示词不能为空');

    const stored = await this.config.settings();
    const profile = resolveTargetProfile(stored.profiles, stored.defaultProfileId, input.profileId);

    const aspectRatio = input.aspectRatio ?? profile.defaults?.aspectRatio;
    const size = input.size ?? profile.defaults?.size;
    const negativePrompt = (input.negativePrompt ?? profile.defaults?.negativePrompt)?.trim() || undefined;
    const steps = input.steps ?? profile.defaults?.steps;
    const cfgScale = input.cfgScale ?? profile.defaults?.cfgScale;
    const samplerName = (input.samplerName ?? profile.defaults?.samplerName)?.trim() || undefined;
    const denoisingStrength = input.denoisingStrength ?? profile.defaults?.denoisingStrength;
    const seed = input.seed;

    assertOptionalGenerationBounds({ aspectRatio, size, seed, steps, cfgScale, denoisingStrength });

    if (input.references && input.references.length > 0 && profile.supportsReferenceImages === false) {
      throw new Error(`生图档案“${profile.name}”已禁用参考图输入`);
    }

    const resolvedRefs = await resolveImageReferences(input.references, {
      locateEntry:
        this.creation && input.workId ? async entryId => this.locateWorkEntryImage(input.workId!, entryId) : undefined,
      locateAttachment: input.locateAttachment
    });

    const context: ImagesContext = {
      input: [{ type: 'text', text: prompt }, ...resolvedRefs.images]
    };

    const metadata: Record<string, unknown> = {
      ...(negativePrompt ? { negativePrompt } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(cfgScale !== undefined ? { cfgScale } : {}),
      ...(samplerName ? { samplerName } : {}),
      ...(denoisingStrength !== undefined ? { denoisingStrength } : {}),
      ...(profile.comfyWorkflowJson ? { comfyWorkflowJson: profile.comfyWorkflowJson } : {}),
      ...(this.comfyPollIntervalMs !== undefined ? { comfyPollIntervalMs: this.comfyPollIntervalMs } : {})
    };

    const options: ImagesOptions = {
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(size ? { size } : {}),
      ...(profile.apiKey ? { apiKey: profile.apiKey } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      maxRetries: 0,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {})
    };

    const response = await dispatchImageGeneration(profile, context, options);
    if (response.stopReason === 'aborted') {
      const abortError = new Error(response.errorMessage || '图像生成已取消');
      abortError.name = 'AbortError';
      throw abortError;
    }
    if (response.stopReason !== 'stop') {
      throw new Error(response.errorMessage || '图像生成失败');
    }

    const texts: string[] = [];
    const rawImages: Array<{ mimeType: string; bytes: Uint8Array }> = [];
    for (const part of response.output) {
      if (part.type === 'text') {
        const text = part.text.trim();
        if (text) texts.push(text);
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(part.data, 'base64'));
      if (bytes.byteLength === 0) continue;
      const mimeType = part.mimeType?.split(';')[0]?.trim().toLowerCase() || sniffImageMimeType(bytes);
      rawImages.push({ mimeType, bytes });
    }

    if (rawImages.length === 0) {
      throw new Error(texts[0] ? `模型未返回图片：${texts[0]}` : '模型未返回可用图片');
    }

    const createdAt = response.timestamp || Date.now();
    const images: GeneratedImageArtifact[] = rawImages.map((item, index) => ({
      fileName: buildGeneratedFileName(createdAt, index, rawImages.length, item.mimeType),
      mimeType: item.mimeType,
      bytes: item.bytes
    }));

    const extraParams: ImageGenerationExtraParams = {
      profileId: profile.id,
      profileName: profile.name,
      ...(seed !== undefined ? { seed } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(cfgScale !== undefined ? { cfgScale } : {}),
      ...(samplerName ? { samplerName } : {}),
      ...(denoisingStrength !== undefined ? { denoisingStrength } : {})
    };

    const generation: ImageGenerationRecordInput = {
      prompt,
      negativePrompt: negativePrompt ?? null,
      provider: profile.api,
      model: profile.model,
      aspectRatio: aspectRatio ?? null,
      size: size ?? null,
      params: extraParams,
      references: resolvedRefs.summaries,
      source: input.source,
      sourceSessionId: input.sourceSessionId ?? null,
      usage: summarizeImageUsage(response.usage),
      createdAt
    };

    return {
      images,
      texts,
      ...(response.usage ? { usage: response.usage } : {}),
      generation
    };
  }

  /** 手动生图：将结果落盘至作品本机暂存区并支持按 requestId 取消。 */
  async generateManual(
    input: ManualImageGenerationInput,
    locateAttachment?: RunImageGenerationInput['locateAttachment']
  ): Promise<StagedGeneratedImage[]> {
    const requestId = input.requestId.trim();
    if (!requestId) throw new Error('生图请求标识不能为空');
    const workId = input.workId.trim();
    if (!workId) throw new Error('作品标识不能为空');
    if (this.activeManual.has(requestId)) throw new Error('该生图请求正在进行中');

    const controller = new AbortController();
    this.activeManual.set(requestId, { workId, controller });
    try {
      const result = await this.generate({
        workId,
        profileId: input.profileId,
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        aspectRatio: input.aspectRatio,
        size: input.size,
        seed: input.seed,
        steps: input.steps,
        cfgScale: input.cfgScale,
        samplerName: input.samplerName,
        denoisingStrength: input.denoisingStrength,
        references: input.references,
        source: 'manual',
        sourceSessionId: null,
        signal: controller.signal,
        locateAttachment
      });
      const saved = await this.staging.save(
        workId,
        result.images.map(image => ({ ...image, generation: result.generation }))
      );
      this.onStagedChanged?.(workId);
      return saved;
    } finally {
      this.activeManual.delete(requestId);
    }
  }

  cancelManual(requestId: string): boolean {
    const entry = this.activeManual.get(requestId.trim());
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  abortWork(workId: string): void {
    for (const entry of this.activeManual.values()) {
      if (entry.workId === workId) entry.controller.abort();
    }
  }

  listStaged(workId: string): Promise<StagedGeneratedImage[]> {
    return this.staging.list(workId);
  }

  locateStaged(workId: string, imageId: string): Promise<{ item: StagedGeneratedImage; path: string }> {
    return this.staging.locate(workId, imageId);
  }

  async deleteStaged(workId: string, imageId: string): Promise<boolean> {
    const removed = await this.staging.remove(workId, imageId);
    if (removed) this.onStagedChanged?.(workId);
    return removed;
  }

  async clearUnarchivedStaged(workId: string): Promise<number> {
    const removed = await this.staging.clearUnarchived(workId);
    if (removed > 0) this.onStagedChanged?.(workId);
    return removed;
  }

  cleanupWorkStaging(workId: string): Promise<void> {
    return this.staging.deleteWork(workId);
  }

  /** 将暂存区或会话附件中的生成图原子归档到作品资料树，并同步标记已归档。 */
  async saveGeneratedImage(
    input: SaveGeneratedImageInput,
    resolveSessionSource?: (sessionId: string, attachmentId: string) => Promise<ResolvedSessionImageSource>
  ): Promise<Entry> {
    if (!this.creation) throw new Error('当前宿主未装配作品服务，无法归档图片');

    let sourcePath: string;
    let generation: ImageGenerationRecordInput;
    let onArchived: (entryId: string) => Promise<void>;

    if (input.source.kind === 'staged') {
      const imageId = input.source.imageId;
      const located = await this.staging.locate(input.workId, imageId);
      sourcePath = located.path;
      generation = located.item.generation;
      onArchived = async entryId => {
        await this.staging.markArchived(input.workId, imageId, entryId);
        this.onStagedChanged?.(input.workId);
      };
    } else {
      if (!resolveSessionSource) throw new Error('当前宿主不支持从会话附件归档图片');
      const resolved = await resolveSessionSource(input.source.sessionId, input.source.attachmentId);
      sourcePath = resolved.path;
      generation = resolved.generation;
      onArchived = resolved.markArchived;
    }

    const trimmedName = input.fileName.trim();
    if (!trimmedName) throw new Error('文件名不能为空');
    const sourceExt = extname(sourcePath) || '.png';
    const fileName = extname(trimmedName) ? trimmedName : `${trimmedName}${sourceExt}`;

    const created = await this.creation.addGeneratedImageFile({
      commandId: input.commandId,
      workId: input.workId,
      parentId: input.parentId,
      sourcePath,
      fileName,
      title: input.title,
      imageGeneration: generation
    });
    if (!created.ok) {
      throw new Error(created.error.message);
    }

    await onArchived(created.value.id);
    return created.value;
  }

  abortAll(): void {
    for (const entry of this.activeManual.values()) {
      entry.controller.abort();
    }
    this.activeManual.clear();
  }

  private async locateWorkEntryImage(workId: string, entryId: string): Promise<{ path: string; name: string }> {
    const located = await this.creation!.execute({
      method: 'locateFile',
      input: { workId, entryId, trashed: false }
    });
    if (!located.ok) throw new Error(located.error.message);
    const listed = await this.creation!.execute({
      method: 'listEntries',
      input: { workId }
    });
    const entry = listed.ok ? listed.value.find(item => item.id === entryId) : undefined;
    return {
      path: located.value.path,
      name: entry?.title || entry?.fileName || entryId
    };
  }
}

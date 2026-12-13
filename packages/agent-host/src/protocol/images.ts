import type { ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import type { ConnectionCredentials } from './connection.ts';

/** Agent 生图工具名；在所有编辑模式下受全局/会话开关与外部路径授权边界约束。 */
export const generateImageToolName = 'generate_image';

/** 会话 JSONL 中保存本会话生图开关覆写的自定义记录类型。 */
export const imageGenerationPolicyEntryType = 'chaptale-image-generation-policy';

/** 会话 JSONL 中记录会话生成图已归档至资料树的轻量标记。 */
export const imageArchivedEntryType = 'chaptale-image-archived';

/** 宿主支持的 6 种生图协议。 */
export const imageGenerationApis = [
  'openai-images',
  'google-gemini-images',
  'openrouter-chat-images',
  'openrouter-images',
  'sd-webui',
  'comfyui'
] as const;
export type ImageGenerationApi = (typeof imageGenerationApis)[number];

/** 通用语义画幅比例，由各协议适配器映射到目标参数。 */
export const imageAspectRatios = ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9'] as const;
export type ImageAspectRatio = (typeof imageAspectRatios)[number];

/** 通用语义清晰度档位。 */
export const imageResolutionSizes = ['1K', '2K', '4K'] as const;
export type ImageResolutionSize = (typeof imageResolutionSizes)[number];

/** ComfyUI 工作流模板支持的固定占位符。 */
export const comfyUiPlaceholders = [
  '{{prompt}}',
  '{{negative_prompt}}',
  '{{width}}',
  '{{height}}',
  '{{seed}}',
  '{{steps}}',
  '{{cfg}}',
  '{{denoise}}',
  '{{image_1}}'
] as const;

/** 每个作品在本机手动生图暂存区最多保留的图片数。 */
export const maxStagedImagesPerWork = 50;

export interface ImageGenerationDefaults {
  aspectRatio?: ImageAspectRatio;
  size?: ImageResolutionSize;
  negativePrompt?: string;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  denoisingStrength?: number;
}

/** 面向界面的脱敏生图档案视图（不含明文 apiKey）。 */
export interface ImageProfileView {
  id: string;
  name: string;
  api: ImageGenerationApi;
  baseUrl: string;
  model: string;
  headers?: Record<string, string>;
  supportsReferenceImages?: boolean;
  defaults?: ImageGenerationDefaults;
  /** 仅 api === 'comfyui' 时使用：导出的 API 格式工作流 JSON 字符串。 */
  comfyWorkflowJson?: string;
  hasApiKey: boolean;
}

/** 保存和测试使用相同的密钥及请求头选择。 */
export interface ImageProfileSave extends Omit<ImageProfileView, 'hasApiKey'>, ConnectionCredentials {}

export interface ImageGenerationSettingsView {
  allowAgent: boolean;
  defaultProfileId: string | null;
  profiles: ImageProfileView[];
}

export interface ImageGenerationSettingsSave {
  allowAgent: boolean;
  defaultProfileId: string | null;
  profiles: ImageProfileSave[];
}

export interface TestImageProfileInput {
  profile: ImageProfileSave;
  existingProfileId?: string;
}

export interface TestImageProfileResult {
  ok: true;
  message: string;
  /** SD WebUI 等支持模型发现的协议返回可用模型名列表。 */
  models?: string[];
}

/** 参考图输入：支持作品图片条目、会话附件、本机绝对路径与手动面板传入的字节（粘贴/拖放）。 */
export type ImageGenerationReferenceInput =
  | { kind: 'entry'; entryId: string }
  | { kind: 'attachment'; sessionId: string; attachmentId: string }
  | { kind: 'path'; path: string; name?: string }
  | { kind: 'bytes'; name: string; mimeType?: string; data: Uint8Array };

/** 作者手动生图请求参数。 */
export interface ManualImageGenerationInput {
  requestId: string;
  workId: string;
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
}

/** 作品本机暂存区中的一张手动生成图记录（不进 .chaptale 作品包）。 */
export interface StagedGeneratedImage {
  id: string;
  workId: string;
  fileName: string;
  mimeType: string;
  size: number;
  generation: ImageGenerationRecordInput;
  archivedEntryId?: string;
  createdAt: number;
}

/** 对话工具结果中投影给界面的生成图摘要（只传附件 ID 与溯源，不传 base64）。 */
export interface SessionGeneratedImage {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  size: number;
  generation: ImageGenerationRecordInput;
  archivedEntryId?: string;
}

/** 统一的“保存到资料树”命令输入：宿主直接从暂存区或会话附件读盘并原子落库。 */
export interface SaveGeneratedImageInput {
  commandId: string;
  workId: string;
  parentId: string | null;
  fileName: string;
  title?: string;
  source: { kind: 'staged'; imageId: string } | { kind: 'session'; sessionId: string; attachmentId: string };
}

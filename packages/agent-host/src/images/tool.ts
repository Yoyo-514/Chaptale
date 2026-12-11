import type { TextContent, Usage } from '@earendil-works/pi-ai';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Type, type Static } from 'typebox';

import { saveGeneratedAttachment } from '../attachments/index.ts';
import {
  generateImageToolName,
  imageAspectRatios,
  imageResolutionSizes,
  type ImageGenerationReferenceInput,
  type SessionGeneratedImage
} from '../protocol/index.ts';
import type { HostImageGenerationService } from './service.ts';

export { generateImageToolName };

const aspectRatioSchema = Type.Union(imageAspectRatios.map(ratio => Type.Literal(ratio)));
const sizeSchema = Type.Union(imageResolutionSizes.map(size => Type.Literal(size)));

const generateImageParameters = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description: '画面描述提示词，清晰说明主体、构图、氛围与画风。'
    }),
    negativePrompt: Type.Optional(
      Type.String({
        description: '可选负向提示词（主要用于 SD WebUI 与 ComfyUI）。'
      })
    ),
    profileId: Type.Optional(
      Type.String({
        minLength: 1,
        description: '可选生图档案 ID；省略时使用作者设置的默认生图档案。'
      })
    ),
    aspectRatio: Type.Optional(aspectRatioSchema),
    size: Type.Optional(sizeSchema),
    referenceEntryIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: '可选当前作品资料区中的参考图片条目 ID 列表。'
      })
    ),
    referenceAttachmentIds: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: '可选当前会话中已有图片附件的 ID 列表（如作者发送的图片或之前生成的图片）。'
      })
    ),
    referencePaths: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: '可选本机参考图片路径（相对于工作目录或绝对路径）；指向工作目录外时需作者授权。'
      })
    ),
    seed: Type.Optional(Type.Integer({ description: '可选随机种子。' })),
    steps: Type.Optional(Type.Integer({ minimum: 1, description: '可选采样步数（SD WebUI / ComfyUI）。' })),
    cfgScale: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: '可选 CFG 引导系数。' })),
    samplerName: Type.Optional(Type.String({ minLength: 1, description: '可选采样器名称（SD WebUI）。' })),
    denoisingStrength: Type.Optional(
      Type.Number({ minimum: 0, maximum: 1, description: '可选图生图重绘幅度（0 到 1）。' })
    )
  },
  { additionalProperties: false }
);

type GenerateImageParams = Static<typeof generateImageParameters>;

export interface GenerateImageSessionBinding {
  workId: string | null;
  sessionFile: string;
  recordUsage: (provider: string, model: string, usage: Usage, note?: string) => void;
  locateAttachment: (attachmentId: string) => Promise<{ path: string; name: string; mimeType: string }>;
}

export interface GenerateImageToolOptions {
  service: HostImageGenerationService;
  resolveSession: (sessionId: string) => GenerateImageSessionBinding;
}

/** 创建挂载到 Agent 会话的 generate_image 工具；产出写入当前会话附件，不自动改动作品资料树。 */
export function createGenerateImageTool(options: GenerateImageToolOptions): ToolDefinition {
  return defineTool({
    name: generateImageToolName,
    label: '生成图片',
    description:
      '根据提示词和可选参考图生成插图、人设图或场景概念图。生成的图片会保存在当前会话中供作者预览与决定是否存入资料树；在讨论、审阅与直接模式下均可调用，绝不自动修改作品正文或资料树。',
    parameters: generateImageParameters,
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = rawParams as GenerateImageParams;
      const sessionId = ctx.sessionManager.getSessionId();
      const binding = options.resolveSession(sessionId);

      const references: ImageGenerationReferenceInput[] = [];
      for (const entryId of params.referenceEntryIds ?? []) {
        references.push({ kind: 'entry', entryId });
      }
      for (const attachmentId of params.referenceAttachmentIds ?? []) {
        references.push({ kind: 'attachment', sessionId, attachmentId });
      }
      for (const rawPath of params.referencePaths ?? []) {
        references.push({ kind: 'path', path: resolve(ctx.cwd, rawPath) });
      }

      const result = await options.service.generate({
        workId: binding.workId ?? undefined,
        profileId: params.profileId,
        prompt: params.prompt,
        negativePrompt: params.negativePrompt,
        aspectRatio: params.aspectRatio,
        size: params.size,
        seed: params.seed,
        steps: params.steps,
        cfgScale: params.cfgScale,
        samplerName: params.samplerName,
        denoisingStrength: params.denoisingStrength,
        references: references.length > 0 ? references : undefined,
        source: 'agent',
        sourceSessionId: sessionId,
        signal,
        locateAttachment: (_sid, attachmentId) => binding.locateAttachment(attachmentId)
      });

      const createdDirs: string[] = [];
      const generatedImages: SessionGeneratedImage[] = [];

      try {
        for (const image of result.images) {
          const saved = await saveGeneratedAttachment(binding.sessionFile, sessionId, image);
          createdDirs.push(dirname(saved.path));
          generatedImages.push({
            attachmentId: saved.id,
            fileName: saved.name,
            mimeType: saved.mimeType,
            size: saved.size,
            generation: result.generation
          });
        }
      } catch (error) {
        await Promise.all(createdDirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
        throw error;
      }

      if (result.usage) {
        binding.recordUsage(result.generation.provider, result.generation.model, result.usage, generateImageToolName);
      }

      const summaryParts = [
        `已生成 ${generatedImages.length} 张图片（模型：${result.generation.model}${
          result.generation.aspectRatio ? `，比例：${result.generation.aspectRatio}` : ''
        }${result.generation.size ? `，清晰度：${result.generation.size}` : ''}）。`,
        `会话附件：${generatedImages.map(item => `${item.fileName}（attachmentId: ${item.attachmentId}）`).join('、')}。`,
        '图片已附在当前对话中，作者可直接预览或决定是否保存到作品资料树。'
      ];
      if (result.texts.length > 0) {
        summaryParts.push(`生图模型附注：${result.texts.join('\n')}`);
      }

      const textBlock: TextContent = { type: 'text', text: summaryParts.join('\n') };
      // 图片原件已落盘到当前会话附件目录，这里仅持久化轻量摘要与 details，避免 JSONL 膨胀；
      // 发给模型前由 sessionAttachmentContextExtension 按当前对话模型是否支持读图动态水合并缩放。
      return {
        content: [textBlock],
        details: {
          generatedImages,
          provider: result.generation.provider,
          model: result.generation.model
        }
      };
    }
  });
}

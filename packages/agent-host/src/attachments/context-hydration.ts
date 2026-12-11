import type { ImageContent } from '@earendil-works/pi-ai';
import {
  convertToPng,
  type ContextEvent,
  type ExtensionContext,
  type ExtensionFactory,
  formatDimensionNote,
  resizeImage
} from '@earendil-works/pi-coding-agent';
import { readFile } from 'node:fs/promises';

import {
  type ChatAttachment,
  formatAttachmentSize,
  generateImageToolName,
  type SessionGeneratedImage
} from '../protocol/index.ts';
import { locateSessionAttachment } from './store.ts';

export const attachmentsBlockPrefix = '<attachments>\n';
export const attachmentsBlockSuffix = '\n</attachments>\n\n';

export interface HydratedAttachmentNote {
  detail: string;
}

/** 序列化 JSON 到 HTML 注释内，转义 `-->` 防止文件名提前截断注释。 */
export function serializePromptCommentJson(value: unknown): string {
  return JSON.stringify(value).replace(/-->/gu, '--\\u003e');
}

/** 格式化已落盘的会话附件清单；写入 JSONL 时不写本机绝对路径，发给模型前再补齐路径与图片说明。 */
export function formatAttachmentsBlock(
  attachments: readonly ChatAttachment[],
  notes?: ReadonlyMap<string, HydratedAttachmentNote>
): string {
  const lines = attachments.map(item => {
    const kind = item.kind === 'image' ? '图片' : '文件';
    const size = formatAttachmentSize(item.size);
    const hydrated = notes?.get(item.id)?.detail;
    return hydrated
      ? `- ${item.name}（${kind}，${size}；${hydrated}）`
      : `- ${item.name}（${kind}，${size}，attachmentId: ${item.id}）`;
  });
  return `${attachmentsBlockPrefix}<!--${serializePromptCommentJson(attachments)}-->\n作者附带的会话附件：\n${lines.join('\n')}${attachmentsBlockSuffix}`;
}

const leadingContextBlocks = [
  ['<editor_context>\n', '\n</editor_context>\n\n'],
  ['<referenced_entries>\n', '\n</referenced_entries>\n\n']
] as const;

function locateAttachmentsBlock(raw: string): { start: number; end: number; attachments: ChatAttachment[] } | null {
  let cursor = 0;
  for (const [prefix, suffix] of leadingContextBlocks) {
    if (!raw.startsWith(prefix, cursor)) continue;
    const end = raw.indexOf(suffix, cursor + prefix.length);
    if (end === -1) return null;
    cursor = end + suffix.length;
  }
  if (!raw.startsWith(attachmentsBlockPrefix, cursor)) return null;
  const end = raw.indexOf(attachmentsBlockSuffix, cursor + attachmentsBlockPrefix.length);
  if (end === -1) return null;
  const block = raw.slice(cursor + attachmentsBlockPrefix.length, end);
  const commentEnd = block.indexOf('-->\n');
  if (!block.startsWith('<!--') || commentEnd === -1) return null;
  try {
    const parsed = JSON.parse(block.slice(4, commentEnd)) as ChatAttachment[];
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return { start: cursor, end: end + attachmentsBlockSuffix.length, attachments: parsed };
  } catch {
    return null;
  }
}

interface CachedImage {
  image?: ImageContent;
  note: string;
}

interface ResizeLimits {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
}

const directImageMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function normalizeDirectMime(mimeType: string): string | null {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg') return 'image/jpeg';
  return directImageMimes.has(base) ? base : null;
}

function modelResizeLimits(model: ExtensionContext['model']): ResizeLimits | undefined {
  return (model as { inputLimits?: { images?: { resize?: ResizeLimits } } } | undefined)?.inputLimits?.images?.resize;
}

function cacheKey(attachmentId: string, limits: ResizeLimits | undefined): string {
  return `${attachmentId}:${limits?.maxWidth ?? ''}:${limits?.maxHeight ?? ''}:${limits?.maxBytes ?? ''}:${limits?.jpegQuality ?? ''}`;
}

async function loadImageForModel(
  filePath: string,
  mimeType: string,
  limits: ResizeLimits | undefined
): Promise<CachedImage> {
  const rawBytes = await readFile(filePath);
  let targetBytes: Uint8Array = rawBytes;
  let targetMime = normalizeDirectMime(mimeType);
  const notes: string[] = [];

  if (!targetMime) {
    const converted = await convertToPng(rawBytes.toString('base64'), mimeType);
    if (!converted) {
      return { note: '图片无法转换为模型支持的格式，已省略图片内容' };
    }
    targetBytes = Buffer.from(converted.data, 'base64');
    targetMime = converted.mimeType;
    notes.push(`已由 ${mimeType} 转为 ${targetMime}`);
  }

  const resized = await resizeImage(targetBytes, targetMime, limits);
  if (resized) {
    const dimensionNote = formatDimensionNote(resized);
    if (dimensionNote) notes.push(dimensionNote);
    return {
      image: { type: 'image', data: resized.data, mimeType: resized.mimeType },
      note: notes.length ? `已随本消息附带图片内容；${notes.join('；')}` : '已随本消息附带图片内容'
    };
  }

  // 若图片超过尺寸上限且无法进一步压缩，安全降级为文字说明，避免整轮请求被供应商拒绝。
  return { note: '图片超出模型内联大小限制且无法缩放，已省略图片内容' };
}

/**
 * 在每次发给 LLM 前，按当前会话附件目录把用户消息里的轻量化 `<attachments>` 展开为模型可用输入：
 * - 支持读图的模型：从磁盘读原图、按模型规格缩放并缓存为 ImageContent 附在当次请求里，不写回 JSONL；
 * - 不支持读图的模型：跳过图片块并附文字说明，允许中途切换纯文本模型继续对话；
 * - 非图片附件：填入当前机器的真实绝对路径，由 Agent 用已自动放行的只读工具按需读取。
 */
export function sessionAttachmentContextExtension(sessionFile: string, sessionId: string): ExtensionFactory {
  const imageCache = new Map<string, CachedImage>();

  return pi => {
    pi.on('context', async (event: ContextEvent, ctx: ExtensionContext) => {
      const model = ctx.model;
      const supportsImages = Boolean(model?.input.includes('image'));
      const limits = modelResizeLimits(model);
      let changed = false;

      const messages = await Promise.all(
        event.messages.map(async message => {
          if (message.role === 'toolResult' && message.toolName === generateImageToolName) {
            const generated = (message.details as { generatedImages?: unknown } | undefined)?.generatedImages;
            if (!Array.isArray(generated) || generated.length === 0) return message;
            const items = generated.filter(
              (item): item is SessionGeneratedImage =>
                Boolean(item) &&
                typeof item === 'object' &&
                typeof (item as SessionGeneratedImage).attachmentId === 'string'
            );
            if (items.length === 0) return message;

            const existingBlocks = Array.isArray(message.content) ? message.content : [];
            const textBlocks = existingBlocks.filter(block => block.type !== 'image');

            if (!supportsImages) {
              if (textBlocks.length === existingBlocks.length) return message;
              changed = true;
              return { ...message, content: textBlocks };
            }

            const hydratedImages: ImageContent[] = [];
            for (const item of items) {
              let located: Awaited<ReturnType<typeof locateSessionAttachment>>;
              try {
                located = await locateSessionAttachment(sessionFile, sessionId, item.attachmentId);
              } catch {
                continue;
              }
              const key = cacheKey(item.attachmentId, limits);
              let cached = imageCache.get(key);
              if (!cached) {
                cached = await loadImageForModel(located.path, located.mimeType, limits);
                imageCache.set(key, cached);
              }
              if (cached.image) hydratedImages.push(cached.image);
            }

            if (hydratedImages.length === 0) return message;
            changed = true;
            return { ...message, content: [...textBlocks, ...hydratedImages] };
          }

          if (message.role !== 'user') return message;

          const text =
            typeof message.content === 'string'
              ? message.content
              : message.content
                  .filter(block => block.type === 'text')
                  .map(block => block.text)
                  .join('');

          const found = locateAttachmentsBlock(text);
          if (!found) return message;

          changed = true;
          const notes = new Map<string, HydratedAttachmentNote>();
          const images: ImageContent[] = [];

          for (const attachment of found.attachments) {
            let located: Awaited<ReturnType<typeof locateSessionAttachment>>;
            try {
              located = await locateSessionAttachment(sessionFile, sessionId, attachment.id);
            } catch {
              notes.set(attachment.id, { detail: '原件文件已缺失，无法读取' });
              continue;
            }

            if (attachment.kind !== 'image') {
              notes.set(attachment.id, {
                detail: `文件路径：${located.path}；可用 read 等只读工具按需读取，请勿修改原件`
              });
              continue;
            }

            if (!supportsImages) {
              notes.set(attachment.id, {
                detail: `当前模型不支持读图，未能查看图片内容；文件路径：${located.path}`
              });
              continue;
            }

            const key = cacheKey(attachment.id, limits);
            let cached = imageCache.get(key);
            if (!cached) {
              cached = await loadImageForModel(located.path, located.mimeType, limits);
              imageCache.set(key, cached);
            }
            if (cached.image) images.push(cached.image);
            notes.set(attachment.id, { detail: cached.note });
          }

          const hydratedText = `${text.slice(0, found.start)}${formatAttachmentsBlock(found.attachments, notes)}${text.slice(found.end)}`;
          if (typeof message.content === 'string') {
            return images.length > 0
              ? { ...message, content: [{ type: 'text' as const, text: hydratedText }, ...images] }
              : { ...message, content: hydratedText };
          }

          const nonText = message.content.filter(block => block.type !== 'text');
          return {
            ...message,
            content: [{ type: 'text' as const, text: hydratedText }, ...nonText, ...images]
          };
        })
      );

      return changed ? { messages } : undefined;
    });
  };
}

import type { ImageContent } from '@earendil-works/pi-ai';
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

import type { ImageReferenceSummary } from '@chaptale/creation/contracts';

import { inferAttachmentMimeType, isBitmapImageMime } from '../attachments/store.ts';
import {
  attachmentSizeLimitHint,
  formatAttachmentSize,
  maxAttachmentBytes,
  type ImageGenerationReferenceInput
} from '../protocol/index.ts';
import { sniffImageMimeType } from './params.ts';

export interface ImageReferenceResolvers {
  locateEntry?: (entryId: string) => Promise<{ path: string; name: string; mimeType?: string }>;
  locateAttachment?: (
    sessionId: string,
    attachmentId: string
  ) => Promise<{ path: string; name: string; mimeType: string }>;
}

export interface ResolvedImageReferences {
  images: ImageContent[];
  summaries: ImageReferenceSummary[];
}

function resolveBitmapMime(bytes: Uint8Array, fileName: string, providedMime?: string): string {
  const sniffed = sniffImageMimeType(bytes, '');
  const mimeType = sniffed || inferAttachmentMimeType(fileName, providedMime);
  if (!isBitmapImageMime(mimeType)) {
    throw new Error(`参考图“${fileName}”不是受支持的位图图片格式`);
  }
  return mimeType;
}

function assertByteSize(bytes: Uint8Array, label: string): void {
  if (bytes.byteLength === 0) {
    throw new Error(`参考图“${label}”内容为空`);
  }
  if (bytes.byteLength > maxAttachmentBytes) {
    throw new Error(
      `参考图“${label}”（${formatAttachmentSize(bytes.byteLength)}）超出限制：${attachmentSizeLimitHint}`
    );
  }
}

async function readImageFile(
  filePath: string,
  label: string,
  providedMime?: string
): Promise<{ mimeType: string; data: string }> {
  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) {
    throw new Error(`参考图文件不存在或不可读取：${label}`);
  }
  if (info.size === 0) {
    throw new Error(`参考图“${label}”内容为空`);
  }
  if (info.size > maxAttachmentBytes) {
    throw new Error(`参考图“${label}”（${formatAttachmentSize(info.size)}）超出限制：${attachmentSizeLimitHint}`);
  }
  const bytes = new Uint8Array(await readFile(filePath));
  const mimeType = resolveBitmapMime(bytes, basename(filePath), providedMime);
  return { mimeType, data: Buffer.from(bytes).toString('base64') };
}

/**
 * 统一解析生图参考图输入（作品资料条目、会话附件、本机路径、前端传入字节），
 * 输出供模型消费的 ImageContent 与脱敏溯源摘要（绝不写入本机绝对路径）。
 */
export async function resolveImageReferences(
  inputs: readonly ImageGenerationReferenceInput[] | undefined,
  resolvers: ImageReferenceResolvers = {}
): Promise<ResolvedImageReferences> {
  if (!inputs || inputs.length === 0) return { images: [], summaries: [] };

  const images: ImageContent[] = [];
  const summaries: ImageReferenceSummary[] = [];

  for (const input of inputs) {
    if (input.kind === 'entry') {
      if (!resolvers.locateEntry) throw new Error('当前上下文不支持按作品条目引用参考图');
      const located = await resolvers.locateEntry(input.entryId);
      const image = await readImageFile(located.path, located.name, located.mimeType);
      images.push({ type: 'image', ...image });
      summaries.push({ kind: 'entry', label: located.name, entryId: input.entryId });
      continue;
    }

    if (input.kind === 'attachment') {
      if (!resolvers.locateAttachment) throw new Error('当前上下文不支持按会话附件引用参考图');
      const located = await resolvers.locateAttachment(input.sessionId, input.attachmentId);
      const image = await readImageFile(located.path, located.name, located.mimeType);
      images.push({ type: 'image', ...image });
      summaries.push({ kind: 'attachment', label: located.name });
      continue;
    }

    if (input.kind === 'path') {
      if (!isAbsolute(input.path)) throw new Error('参考图路径必须是绝对路径');
      const label = basename((input.name || input.path).replace(/\\/gu, '/')) || '参考图';
      const image = await readImageFile(input.path, label);
      images.push({ type: 'image', ...image });
      summaries.push({ kind: 'local_file', label });
      continue;
    }

    const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
    const label = basename((input.name || '参考图').replace(/\\/gu, '/')) || '参考图';
    assertByteSize(bytes, label);
    const mimeType = resolveBitmapMime(bytes, label, input.mimeType);
    images.push({ type: 'image', mimeType, data: Buffer.from(bytes).toString('base64') });
    summaries.push({ kind: 'local_file', label });
  }

  return { images, summaries };
}

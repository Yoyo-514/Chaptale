import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync } from 'node:fs';
import { copyFile, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';

import {
  attachmentSizeLimitHint,
  type ChatAttachment,
  formatAttachmentSize,
  maxAttachmentBytes,
  maxMessageAttachments,
  type MessageAttachmentInput
} from '../protocol/index.ts';

/** 会话附件统一存放在 JSONL 同级目录下的 `attachments/<sessionId>/<attachmentId>/<fileName>`。 */
const attachmentsFolder = 'attachments';

const imageMimeByExt: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff'
};

const commonMimeByExt: Record<string, string> = {
  ...imageMimeByExt,
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.presentationml.presentation',
  '.rtf': 'application/rtf',
  '.epub': 'application/epub+zip',
  '.svg': 'image/svg+xml'
};

const defaultExtByImageMime: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/tiff': '.tiff'
};

function isSafeSegment(value: string): boolean {
  return Boolean(value) && value !== '.' && value !== '..' && basename(value) === value && !/[\\/:]/.test(value);
}

function normalizeMimeType(mimeType?: string): string | undefined {
  const cleaned = mimeType?.split(';')[0]?.trim().toLowerCase();
  return cleaned || undefined;
}

/** 位图图片归为 image（发给视觉模型）；SVG 等矢量文本或未知二进制归为 file（由只读工具处理）。 */
export function isBitmapImageMime(mimeType: string): boolean {
  const normalized = normalizeMimeType(mimeType);
  return Boolean(normalized && normalized.startsWith('image/') && normalized !== 'image/svg+xml');
}

export function inferAttachmentMimeType(fileName: string, provided?: string): string {
  const ext = extname(fileName).toLowerCase();
  const normalized = normalizeMimeType(provided);
  if (normalized && normalized !== 'application/octet-stream') return normalized;
  return commonMimeByExt[ext] ?? normalized ?? 'application/octet-stream';
}

export function inferAttachmentKind(fileName: string, mimeType: string): 'image' | 'file' {
  const ext = extname(fileName).toLowerCase();
  if (ext in imageMimeByExt) return 'image';
  return isBitmapImageMime(mimeType) ? 'image' : 'file';
}

export function sanitizeAttachmentFileName(rawName: string | undefined, mimeType?: string): string {
  const rawBase = basename((rawName ?? '').replace(/\\/gu, '/'));
  const base = Array.from(rawBase, char => (char.charCodeAt(0) < 0x20 || /[<>:"/\\|?*]/u.test(char) ? '_' : char))
    .join('')
    .replace(/[. ]+$/gu, '')
    .trim();
  if (base && base !== '.' && base !== '..') return base;
  const normalized = normalizeMimeType(mimeType);
  const ext = (normalized && defaultExtByImageMime[normalized]) || '.bin';
  return `attachment${ext}`;
}

/** 单个会话的附件根目录；本机会话与备份恢复的只读历史均按 JSONL 所在目录推导。 */
export function sessionAttachmentsDir(sessionFile: string, sessionId: string): string {
  if (!isSafeSegment(sessionId)) throw new Error('会话标识无效');
  return join(dirname(sessionFile), attachmentsFolder, sessionId);
}

function attachmentEntryDir(sessionFile: string, sessionId: string, attachmentId: string): string {
  if (!isSafeSegment(attachmentId)) throw new Error('附件标识无效');
  return join(sessionAttachmentsDir(sessionFile, sessionId), attachmentId);
}

function insideDirectory(root: string, target: string): boolean {
  const left = process.platform === 'win32' ? root.toLowerCase() : root;
  const right = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(left, right);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 判断工具访问的真实路径是否位于当前会话自己的附件目录内（符号链接已由 inspectFsReadTarget 解析）。 */
export async function isInsideSessionAttachments(
  sessionFile: string,
  sessionId: string,
  target: string
): Promise<boolean> {
  if (!isSafeSegment(sessionId)) return false;
  const dir = sessionAttachmentsDir(sessionFile, sessionId);
  const realDir = await realpath(dir).catch(() => null);
  if (!realDir) return false;
  return insideDirectory(realDir, target);
}

export interface MaterializedAttachments {
  attachments: ChatAttachment[];
  rollback: () => Promise<void>;
}

interface PreparedAttachment {
  kind: 'existing' | 'path' | 'bytes';
  existing?: ChatAttachment;
  sourcePath?: string;
  data?: Uint8Array;
  name: string;
  mimeType: string;
  size: number;
  attachmentKind: 'image' | 'file';
}

/**
 * 校验并将消息附件落盘到当前会话附件目录：
 * - 校验单条消息附件个数与单文件 25 MB 上限，全部通过后才写盘；
 * - 已落盘的复用项（撤回重改、编辑分叉）直接验证存在，不重复拷贝；
 * - 返回 rollback 回调，若后续发送失败可清理本次新建目录，不留孤儿文件。
 */
export async function materializeAttachments(
  sessionFile: string,
  sessionId: string,
  inputs: readonly MessageAttachmentInput[]
): Promise<MaterializedAttachments> {
  if (inputs.length === 0) return { attachments: [], rollback: async () => undefined };
  if (inputs.length > maxMessageAttachments) {
    throw new Error(`单条消息最多附带 ${maxMessageAttachments} 个附件`);
  }

  const prepared: PreparedAttachment[] = [];
  for (const input of inputs) {
    if (input.source === 'existing') {
      const located = await locateSessionAttachment(sessionFile, sessionId, input.attachmentId);
      prepared.push({
        kind: 'existing',
        existing: {
          id: located.id,
          name: located.name,
          mimeType: located.mimeType,
          size: located.size,
          kind: located.kind
        },
        name: located.name,
        mimeType: located.mimeType,
        size: located.size,
        attachmentKind: located.kind
      });
      continue;
    }

    if (input.source === 'path') {
      if (!isAbsolute(input.path)) throw new Error('附件路径必须是绝对路径');
      const info = await stat(input.path).catch(() => null);
      if (!info || !info.isFile()) throw new Error(`附件文件不存在或不可读取：${basename(input.path)}`);
      const name = sanitizeAttachmentFileName(input.name || basename(input.path), input.mimeType);
      if (info.size > maxAttachmentBytes) {
        throw new Error(`附件“${name}”（${formatAttachmentSize(info.size)}）超出限制：${attachmentSizeLimitHint}`);
      }
      const mimeType = inferAttachmentMimeType(name, input.mimeType);
      prepared.push({
        kind: 'path',
        sourcePath: input.path,
        name,
        mimeType,
        size: info.size,
        attachmentKind: inferAttachmentKind(name, mimeType)
      });
      continue;
    }

    const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
    const name = sanitizeAttachmentFileName(input.name, input.mimeType);
    if (bytes.byteLength > maxAttachmentBytes) {
      throw new Error(`附件“${name}”（${formatAttachmentSize(bytes.byteLength)}）超出限制：${attachmentSizeLimitHint}`);
    }
    const mimeType = inferAttachmentMimeType(name, input.mimeType);
    prepared.push({
      kind: 'bytes',
      data: bytes,
      name,
      mimeType,
      size: bytes.byteLength,
      attachmentKind: inferAttachmentKind(name, mimeType)
    });
  }

  const createdDirs: string[] = [];
  const rollback = async () => {
    await Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  };

  try {
    const attachments: ChatAttachment[] = [];
    for (const item of prepared) {
      if (item.kind === 'existing') {
        attachments.push(item.existing!);
        continue;
      }
      const id = randomUUID();
      const dir = attachmentEntryDir(sessionFile, sessionId, id);
      await mkdir(dir, { recursive: true });
      createdDirs.push(dir);
      const target = join(dir, item.name);
      if (item.kind === 'path') await copyFile(item.sourcePath!, target);
      else await writeFile(target, item.data!);
      attachments.push({
        id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        kind: item.attachmentKind
      });
    }
    return { attachments, rollback };
  } catch (error) {
    await rollback();
    throw error;
  }
}

/** 将 Agent 生图工具产出的位图写入当前会话附件目录，复用会话附件的备份、迁移与回收站机制。 */
export async function saveGeneratedAttachment(
  sessionFile: string,
  sessionId: string,
  input: { fileName: string; mimeType: string; bytes: Uint8Array }
): Promise<ChatAttachment & { path: string }> {
  const id = randomUUID();
  const safeName = sanitizeAttachmentFileName(input.fileName, input.mimeType);
  const dir = attachmentEntryDir(sessionFile, sessionId, id);
  await mkdir(dir, { recursive: true });
  const target = join(dir, safeName);
  try {
    await writeFile(target, input.bytes);
    return {
      id,
      name: safeName,
      mimeType: input.mimeType,
      size: input.bytes.byteLength,
      kind: 'image',
      path: target
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** 定位指定会话的一条已落盘附件并返回绝对路径与实时文件元数据。 */
export async function locateSessionAttachment(
  sessionFile: string,
  sessionId: string,
  attachmentId: string
): Promise<ChatAttachment & { path: string }> {
  const dir = attachmentEntryDir(sessionFile, sessionId, attachmentId);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('附件文件不存在或已被移除');
    throw error;
  });
  const file = entries.find(entry => entry.isFile());
  if (!file) throw new Error('附件文件不存在或已被移除');
  const fullPath = join(dir, file.name);
  const info = await stat(fullPath);
  const mimeType = inferAttachmentMimeType(file.name);
  return {
    id: attachmentId,
    name: file.name,
    mimeType,
    size: info.size,
    kind: inferAttachmentKind(file.name, mimeType),
    path: fullPath
  };
}

/** 只有目录确实不存在才表示没有附件。访问失败、路径被文件占用时不能只移动历史。 */
export function existingSessionAttachmentsDir(sessionFile: string, sessionId: string): string | null {
  const dir = sessionAttachmentsDir(sessionFile, sessionId);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory()) throw new Error(`会话附件路径不是目录：${dir}`);
  return dir;
}

/** 只改名，不读写文件内容。两次改名之间不让出线程，避免备份扫描到一半。 */
export function moveSessionFiles(source: string, target: string, sessionId: string): () => void {
  const attachments = existingSessionAttachmentsDir(source, sessionId);
  const destination = sessionAttachmentsDir(target, sessionId);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`目标已有会话历史：${target}`);
  mkdirSync(attachments ? dirname(destination) : dirname(target), { recursive: true });
  renameSync(source, target);
  try {
    if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`目标已有附件：${destination}`);
    if (attachments) renameSync(attachments, destination);
  } catch (error) {
    try {
      renameSync(target, source);
    } catch (rollback) {
      throw new Error(
        `附件移动失败：${String(error)}。历史未能移回：${String(rollback)}。请关闭应用，把 ${target} 移回 ${source}。${attachments ? `请保留原附件目录 ${attachments}。` : ''}`,
        { cause: rollback }
      );
    }
    throw new Error(`附件移动失败，原会话已保留。请处理后重试：${String(error)}`, { cause: error });
  }
  // 本机状态提交失败时，按相反方向成对移回，不覆盖原位置的新文件。
  return () => {
    try {
      moveSessionFiles(target, source, sessionId);
    } catch (error) {
      throw new Error(
        `会话未能移回。请关闭应用，检查 ${target} 和 ${source}，将历史和随行附件一并移回原目录。${String(error)}`,
        { cause: error }
      );
    }
  };
}

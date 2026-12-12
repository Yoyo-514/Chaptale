import { computed, ref, toRaw, type Ref } from 'vue';

import {
  attachmentSizeLimitHint,
  formatAttachmentSize,
  maxAttachmentBytes,
  maxMessageAttachments,
  type ChatAttachment,
  type MessageAttachmentInput
} from '@chaptale/agent-host/protocol';
import type { SelectedAttachmentFile } from '@chaptale/desktop/bridge';

export interface DraftAttachment {
  localId: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'file';
  /** 仅图片缩略图使用：主进程返回的 data URL 或前端创建的 Blob ObjectURL。 */
  previewUrl?: string;
  /** previewUrl 由前端 URL.createObjectURL 创建时为 true，移除或释放时必须 revoke。 */
  ownsPreviewUrl?: boolean;
  /** 撤回重改或原地编辑复用已落盘附件时保留其原附件 ID，便于重新加载缩略图。 */
  existingAttachmentId?: string;
  input: MessageAttachmentInput;
}

/** 只有界面草稿持有 File。发送时转成字节，失败后仍可用同一个文件重试。 */
export type ComposerAttachment = Omit<DraftAttachment, 'input'> & {
  input: MessageAttachmentInput | { source: 'browser'; file: File };
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff'
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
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

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function normalizeMime(mime?: string): string | undefined {
  const cleaned = mime?.split(';')[0]?.trim().toLowerCase();
  return cleaned || undefined;
}

/** 与宿主一致：位图图片归为 image，SVG 与非图片文件归为 file。 */
export function isBitmapImageFile(name: string, mimeType?: string): boolean {
  const ext = fileExtension(name);
  if (ext in IMAGE_MIME_BY_EXT) return true;
  const normalized = normalizeMime(mimeType);
  return Boolean(normalized && normalized.startsWith('image/') && normalized !== 'image/svg+xml');
}

function inferMimeType(name: string, provided?: string): string {
  const normalized = normalizeMime(provided);
  if (normalized && normalized !== 'application/octet-stream') return normalized;
  const ext = fileExtension(name);
  return IMAGE_MIME_BY_EXT[ext] ?? normalized ?? 'application/octet-stream';
}

/** 转为纯数据结构（无 Vue 响应式代理），确保可安全通过 Electron 结构化克隆发送。 */
export function toPlainAttachmentInput(input: MessageAttachmentInput): MessageAttachmentInput {
  const raw = toRaw(input);
  if (raw.source === 'existing') {
    return { source: 'existing', attachmentId: raw.attachmentId };
  }
  if (raw.source === 'path') {
    return {
      source: 'path',
      path: raw.path,
      ...(raw.name !== undefined && { name: raw.name }),
      ...(raw.mimeType !== undefined && { mimeType: raw.mimeType })
    };
  }
  const rawBytes = toRaw(raw.data);
  const bytes = new Uint8Array(rawBytes.byteLength);
  bytes.set(rawBytes);
  return {
    source: 'bytes',
    name: raw.name,
    mimeType: raw.mimeType,
    data: bytes
  };
}

export function toPlainAttachmentInputs(inputs: readonly MessageAttachmentInput[]): MessageAttachmentInput[] {
  return inputs.map(toPlainAttachmentInput);
}

/** 构造乐观待发气泡使用的纯附件元数据。 */
export function toOutgoingAttachment(item: ComposerAttachment): ChatAttachment {
  return {
    id: item.existingAttachmentId ?? item.localId,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size,
    kind: item.kind
  };
}

export function revokeDraftAttachment(item: ComposerAttachment) {
  if (item.ownsPreviewUrl && item.previewUrl) {
    URL.revokeObjectURL(item.previewUrl);
    item.previewUrl = undefined;
    item.ownsPreviewUrl = false;
  }
}

export function revokeDraftAttachments(items: readonly ComposerAttachment[]) {
  for (const item of items) revokeDraftAttachment(item);
}

/** 从粘贴或拖放事件的数据传输对象中提取去重后的文件列表。 */
export function extractTransferFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const seen = new Set<File>();
  for (const file of Array.from(data.files ?? [])) {
    if (!seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

/** 判断拖拽事件是否携带本机文件。 */
export function hasDraggedFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

/** 校验待添加附件的体积与数量限制，不通过时返回面向作者的中文提示。 */
export function validateAttachmentAddition(
  existingCount: number,
  incoming: readonly { name: string; size: number }[]
): string | null {
  if (incoming.length === 0) return null;
  if (existingCount + incoming.length > maxMessageAttachments) {
    return `单条消息最多附带 ${maxMessageAttachments} 个附件`;
  }
  for (const file of incoming) {
    if (file.size > maxAttachmentBytes) {
      return `附件“${file.name}”（${formatAttachmentSize(file.size)}）超出限制：${attachmentSizeLimitHint}`;
    }
  }
  return null;
}

/** 从系统文件选择框返回的条目构造待发附件。 */
export function draftFromSelectedFile(file: SelectedAttachmentFile): DraftAttachment {
  const mimeType = inferMimeType(file.name);
  const kind = isBitmapImageFile(file.name, mimeType) ? 'image' : 'file';
  return {
    localId: crypto.randomUUID(),
    name: file.name,
    size: file.size,
    mimeType,
    kind,
    ...(file.previewDataUrl && { previewUrl: file.previewDataUrl }),
    input: { source: 'path', path: file.path, name: file.name, mimeType }
  };
}

/** 粘贴和拖入时同步登记，确保紧跟着的发送能捕获这份附件。 */
export function captureBrowserFile(
  file: File,
  pathForFile?: (file: File) => string,
  fallbackBaseName = '粘贴图片'
): ComposerAttachment {
  const normalizedMime = normalizeMime(file.type);
  const rawName = file.name.trim();
  const isGenericPasteName = !rawName || (fallbackBaseName === '粘贴图片' && rawName.toLowerCase() === 'image.png');
  const ext = normalizedMime ? (EXT_BY_IMAGE_MIME[normalizedMime] ?? '') : '';
  const name = isGenericPasteName && ext ? `${fallbackBaseName}${ext}` : rawName || `${fallbackBaseName}.bin`;
  const mimeType = inferMimeType(name, normalizedMime);
  const kind = isBitmapImageFile(name, mimeType) ? 'image' : 'file';
  const localPath = pathForFile?.(file) ?? '';

  const previewUrl = kind === 'image' && file.size <= maxAttachmentBytes ? URL.createObjectURL(file) : undefined;
  return {
    localId: crypto.randomUUID(),
    name,
    size: file.size,
    mimeType,
    kind,
    ...(previewUrl && { previewUrl, ownsPreviewUrl: true }),
    input: localPath ? { source: 'path', path: localPath, name, mimeType } : { source: 'browser', file }
  };
}

export async function readAttachmentInput(item: ComposerAttachment): Promise<MessageAttachmentInput> {
  const { input, name, mimeType } = item;
  if (input.source !== 'browser') return input;
  // 超限时由批量添加的校验显示文件名和限制，避免读取整块大文件。
  const data = item.size <= maxAttachmentBytes ? new Uint8Array(await input.file.arrayBuffer()) : new Uint8Array(0);
  return { source: 'bytes', name, mimeType, data };
}

/** 历史消息的原地编辑器在添加时就读取附件。 */
export async function draftFromBrowserFile(
  file: File,
  pathForFile?: (file: File) => string,
  fallbackBaseName = '粘贴图片'
): Promise<DraftAttachment> {
  const item = captureBrowserFile(file, pathForFile, fallbackBaseName);
  try {
    return { ...item, input: await readAttachmentInput(item) };
  } catch (cause) {
    revokeDraftAttachment(item);
    throw cause;
  }
}

/** 从已落盘的会话附件构造复用项（用于撤回排队消息或原地编辑保留原附件）。 */
export function draftFromExistingAttachment(attachment: ChatAttachment): DraftAttachment {
  return {
    localId: `existing:${attachment.id}`,
    existingAttachmentId: attachment.id,
    name: attachment.name,
    size: attachment.size,
    mimeType: attachment.mimeType,
    kind: attachment.kind,
    input: { source: 'existing', attachmentId: attachment.id }
  };
}

/** 按会话草稿键管理待发附件，并负责所有本地预览 ObjectURL 的生命周期释放。 */
export function useComposerAttachments(draftKey: Readonly<Ref<string>>) {
  const map = ref<Record<string, ComposerAttachment[]>>({});

  const current = computed(() => map.value[draftKey.value] ?? []);

  function add(items: ComposerAttachment[], key = draftKey.value): { ok: true } | { ok: false; error: string } {
    if (!items.length) return { ok: true };
    const existing = map.value[key] ?? [];
    const error = validateAttachmentAddition(existing.length, items);
    if (error) {
      revokeDraftAttachments(items);
      return { ok: false, error };
    }
    map.value = { ...map.value, [key]: [...existing, ...items] };
    return { ok: true };
  }

  function remove(localId: string, key = draftKey.value) {
    const existing = map.value[key];
    if (!existing?.length) return;
    const target = existing.find(item => item.localId === localId);
    if (!target) return;
    revokeDraftAttachment(target);
    const remaining = existing.filter(item => item.localId !== localId);
    const next = { ...map.value };
    if (remaining.length) next[key] = remaining;
    else delete next[key];
    map.value = next;
  }

  /** 发送时取出当前草稿附件并将预览 URL 所有权移交给待发列表，不在此处 revoke。 */
  function take(key = draftKey.value): ComposerAttachment[] {
    const existing = map.value[key];
    if (!existing?.length) return [];
    const next = { ...map.value };
    delete next[key];
    map.value = next;
    return existing;
  }

  function clear(key = draftKey.value) {
    const existing = map.value[key];
    if (!existing) return;
    revokeDraftAttachments(existing);
    const next = { ...map.value };
    delete next[key];
    map.value = next;
  }

  function migrate(fromKey: string, toKey: string) {
    const existing = map.value[fromKey];
    if (!existing?.length) return;
    const next = { ...map.value, [toKey]: existing };
    delete next[fromKey];
    map.value = next;
  }

  function dispose() {
    for (const list of Object.values(map.value)) revokeDraftAttachments(list);
    map.value = {};
  }

  return {
    current,
    has: (key: string) => Boolean(map.value[key]?.length),
    add,
    remove,
    take,
    clear,
    migrate,
    dispose
  };
}

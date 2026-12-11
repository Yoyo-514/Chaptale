<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, ref, watch } from 'vue';

import { formatAttachmentSize, type ChatAttachment, type ChatEntryReference } from '@chaptale/agent-host/protocol';

import type { AppImagePreviewItem } from '@/components/AppImagePreview';
import { getDesktopApi, hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { useAgentStore } from '../store';

const props = defineProps<{
  references?: readonly ChatEntryReference[];
  attachments?: readonly ChatAttachment[];
  /** 已落盘会话的句柄 ID；乐观待发消息不传，避免请求尚未落盘的附件。 */
  sessionHandleId?: string;
  sessionId?: string | null;
  /** 乐观待发消息附带的本地图片预览 URL。 */
  previewUrls?: Record<string, string>;
}>();

const emit = defineEmits<{
  previewImages: [payload: { items: AppImagePreviewItem[]; index: number }];
}>();

// 单测独立挂载 MessageList 且未安装 Pinia 时保持降级，不中断纯视图渲染。
const hasPinia = Boolean(getCurrentInstance()?.appContext.config.globalProperties.$pinia);
const agent = hasPinia ? useAgentStore() : null;

const imageAttachments = computed(() => (props.attachments ?? []).filter(item => item.kind === 'image'));
const fileAttachments = computed(() => (props.attachments ?? []).filter(item => item.kind === 'file'));
const hasContent = computed(() => Boolean(props.references?.length || props.attachments?.length));

const loadedUrls = ref<Record<string, string>>({});
const failedImages = ref<Record<string, boolean>>({});
const loadingIds = new Set<string>();
let disposed = false;

function revokeLoadedUrl(attachmentId: string) {
  const url = loadedUrls.value[attachmentId];
  if (!url) return;
  URL.revokeObjectURL(url);
  const next = { ...loadedUrls.value };
  delete next[attachmentId];
  loadedUrls.value = next;
}

async function readAttachmentBlob(attachment: ChatAttachment): Promise<Blob> {
  const localUrl = props.previewUrls?.[attachment.id];
  if (localUrl) {
    const response = await fetch(localUrl);
    return response.blob();
  }
  const handleId = props.sessionHandleId;
  if (!handleId || !hasDesktopApi()) throw new Error('无法读取附件原图');
  const read = getDesktopApi().agentHost.readAttachment;
  if (!read) throw new Error('当前环境不支持读取附件');
  const bytes = await read({ id: handleId, attachmentId: attachment.id });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: attachment.mimeType || 'image/png' });
}

async function ensureThumbnail(attachment: ChatAttachment) {
  if (props.previewUrls?.[attachment.id]) return;
  if (loadedUrls.value[attachment.id] || failedImages.value[attachment.id] || loadingIds.has(attachment.id)) return;
  if (!props.sessionHandleId || !hasDesktopApi() || !getDesktopApi().agentHost.readAttachment) return;
  loadingIds.add(attachment.id);
  try {
    const blob = await readAttachmentBlob(attachment);
    if (disposed) return;
    if (!imageAttachments.value.some(item => item.id === attachment.id)) return;
    const url = URL.createObjectURL(blob);
    loadedUrls.value = { ...loadedUrls.value, [attachment.id]: url };
  } catch {
    if (!disposed) failedImages.value = { ...failedImages.value, [attachment.id]: true };
  } finally {
    loadingIds.delete(attachment.id);
  }
}

watch(
  [imageAttachments, () => props.sessionHandleId, () => props.previewUrls],
  ([images]) => {
    const activeIds = new Set(images.map(item => item.id));
    for (const id of Object.keys(loadedUrls.value)) {
      if (!activeIds.has(id)) revokeLoadedUrl(id);
    }
    for (const item of images) void ensureThumbnail(item);
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  disposed = true;
  for (const url of Object.values(loadedUrls.value)) URL.revokeObjectURL(url);
  loadedUrls.value = {};
});

function imageSrc(attachment: ChatAttachment): string | undefined {
  return props.previewUrls?.[attachment.id] ?? loadedUrls.value[attachment.id];
}

function refIcon(item: ChatEntryReference): string {
  if (item.kind === 'directory') return 'i-mingcute-folder-line';
  if (item.kind === 'file') return 'i-mingcute-attachment-line';
  return 'i-mingcute-file-line';
}

function canOpenRef(item: ChatEntryReference): boolean {
  return agent?.canOpenReference(item, props.sessionId ?? null) ?? false;
}

function openRef(item: ChatEntryReference) {
  void agent?.openReference(item, props.sessionId ?? null);
}

const canOpenFile = computed(() =>
  Boolean(props.sessionHandleId && hasDesktopApi() && getDesktopApi().agentHost.openAttachment)
);

async function openFile(attachment: ChatAttachment) {
  if (!props.sessionHandleId || !hasDesktopApi()) return;
  const open = getDesktopApi().agentHost.openAttachment;
  if (!open) return;
  try {
    await open({ id: props.sessionHandleId, attachmentId: attachment.id });
  } catch (cause) {
    if (agent) agent.error = toErrorMessage(cause);
  }
}

function previewImage(index: number) {
  const items: AppImagePreviewItem[] = imageAttachments.value.map(item => ({
    id: item.id,
    alt: item.name,
    thumbnailSrc: imageSrc(item) ?? '',
    loadOriginal: () => readAttachmentBlob(item)
  }));
  emit('previewImages', { items, index });
}
</script>

<template>
  <div v-if="hasContent" class="agent-message-meta" aria-label="消息引用与附件">
    <div v-if="references?.length" class="agent-message-refs">
      <template v-for="item in references" :key="`${item.workId}:${item.entryId}`">
        <button
          v-if="canOpenRef(item)"
          type="button"
          class="agent-message-ref is-clickable"
          :aria-label="`打开引用 ${item.title}`"
          @click="openRef(item)"
        >
          <span :class="refIcon(item)" class="agent-message-chip-icon size-3.5" aria-hidden="true" />
          <span class="agent-message-ref-label">{{ item.title }}</span>
        </button>
        <span v-else class="agent-message-ref">
          <span :class="refIcon(item)" class="agent-message-chip-icon size-3.5" aria-hidden="true" />
          <span class="agent-message-ref-label">{{ item.title }}</span>
        </span>
      </template>
    </div>
    <div v-if="imageAttachments.length" class="agent-message-images">
      <button
        v-for="(item, index) in imageAttachments"
        :key="item.id"
        type="button"
        class="agent-message-image-tile"
        :aria-label="`预览图片 ${item.name}`"
        @click="previewImage(index)"
      >
        <img
          v-if="imageSrc(item)"
          class="agent-message-image-thumb"
          :src="imageSrc(item)"
          :alt="item.name"
          decoding="async"
        />
        <span v-else class="agent-message-image-fallback">
          <span class="i-mingcute-pic-line size-5" aria-hidden="true" />
        </span>
        <span class="agent-message-attachment-name">{{ item.name }}</span>
      </button>
    </div>
    <div v-if="fileAttachments.length" class="agent-message-files">
      <template v-for="item in fileAttachments" :key="item.id">
        <button
          v-if="canOpenFile"
          type="button"
          class="agent-message-file is-clickable"
          :aria-label="`打开附件 ${item.name}`"
          @click="openFile(item)"
        >
          <span class="i-mingcute-attachment-line agent-message-chip-icon size-3.5" aria-hidden="true" />
          <span class="agent-message-attachment-name">{{ item.name }}</span>
          <span class="agent-message-attachment-size">{{ formatAttachmentSize(item.size) }}</span>
        </button>
        <span v-else class="agent-message-file">
          <span class="i-mingcute-attachment-line agent-message-chip-icon size-3.5" aria-hidden="true" />
          <span class="agent-message-attachment-name">{{ item.name }}</span>
          <span class="agent-message-attachment-size">{{ formatAttachmentSize(item.size) }}</span>
        </span>
      </template>
    </div>
  </div>
</template>

<style lang="scss">
.agent-message-meta {
  display: flex;
  max-width: 100%;
  min-width: 0;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
.agent-message-refs,
.agent-message-files {
  display: flex;
  max-width: 100%;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.agent-message-ref,
.agent-message-file {
  display: inline-flex;
  max-width: 100%;
  min-width: 0;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.45;
  text-align: left;
  transition:
    background-color 150ms ease-out,
    border-color 150ms ease-out;
}
.agent-message-ref.is-clickable,
.agent-message-file.is-clickable {
  cursor: pointer;
}
.agent-message-ref.is-clickable:hover,
.agent-message-file.is-clickable:hover {
  border-color: var(--border);
  background: var(--surface-hover);
}
.agent-message-ref.is-clickable:focus-visible,
.agent-message-file.is-clickable:focus-visible,
.agent-message-image-tile:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 1px;
}
.agent-message-chip-icon {
  flex-shrink: 0;
  color: var(--muted-foreground);
}
.agent-message-ref-label,
.agent-message-attachment-name {
  min-width: 0;
  max-width: 16rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-message-attachment-size {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}
.agent-message-images {
  display: flex;
  max-width: 100%;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.agent-message-image-tile {
  display: flex;
  width: 7.5rem;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--foreground);
  font-size: var(--ui-caption-size);
  text-align: left;
  cursor: pointer;
  transition:
    background-color 150ms ease-out,
    border-color 150ms ease-out;
}
.agent-message-image-tile:hover {
  border-color: var(--border);
  background: var(--surface-hover);
}
.agent-message-image-tile .agent-message-attachment-name {
  max-width: 100%;
  color: var(--muted-foreground);
}
.agent-message-image-thumb,
.agent-message-image-fallback {
  width: 100%;
  height: 4.5rem;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
}
.agent-message-image-thumb {
  display: block;
  object-fit: cover;
}
.agent-message-image-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted-foreground);
}
</style>

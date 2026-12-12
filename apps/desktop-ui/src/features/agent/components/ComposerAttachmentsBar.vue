<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

import { formatAttachmentSize, type ChatEntryReference } from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import { AppTooltip } from '@/components/AppTooltip';
import { getDesktopApi, hasDesktopApi } from '@/utils/desktop-api';

import type { ComposerAttachment } from '../session/attachments';

const props = defineProps<{
  references: readonly ChatEntryReference[];
  attachments: readonly ComposerAttachment[];
  sessionHandleId?: string;
  imageBlocked?: boolean;
  compact?: boolean;
}>();

const emit = defineEmits<{
  removeReference: [entryId: string];
  removeAttachment: [localId: string];
}>();

/** 为复用的已落盘图片附件按需加载缩略图 ObjectURL，并在移除或卸载时统一释放。 */
const loadedUrls = ref<Record<string, string>>({});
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

async function ensureExistingPreview(item: ComposerAttachment) {
  const handleId = props.sessionHandleId;
  const attachmentId = item.existingAttachmentId;
  if (!handleId || !attachmentId || item.kind !== 'image' || item.previewUrl) return;
  if (loadedUrls.value[attachmentId] || loadingIds.has(attachmentId)) return;
  if (!hasDesktopApi()) return;
  const read = getDesktopApi().agentHost.readAttachment;
  if (!read) return;
  loadingIds.add(attachmentId);
  try {
    const bytes = await read({ id: handleId, attachmentId });
    if (disposed) return;
    const stillNeeded = props.attachments.some(att => att.existingAttachmentId === attachmentId);
    if (!stillNeeded) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: item.mimeType || 'image/png' }));
    loadedUrls.value = { ...loadedUrls.value, [attachmentId]: url };
  } catch {
    // 附件已缺失或读取失败时退回占位图标，不打断输入体验。
  } finally {
    loadingIds.delete(attachmentId);
  }
}

watch(
  [() => props.attachments, () => props.sessionHandleId],
  ([list]) => {
    const activeIds = new Set(list.map(item => item.existingAttachmentId).filter((id): id is string => Boolean(id)));
    for (const id of Object.keys(loadedUrls.value)) {
      if (!activeIds.has(id)) revokeLoadedUrl(id);
    }
    for (const item of list) void ensureExistingPreview(item);
  },
  { immediate: true, deep: false }
);

onBeforeUnmount(() => {
  disposed = true;
  for (const url of Object.values(loadedUrls.value)) URL.revokeObjectURL(url);
  loadedUrls.value = {};
});

function previewSrc(item: ComposerAttachment): string | undefined {
  return item.previewUrl ?? (item.existingAttachmentId ? loadedUrls.value[item.existingAttachmentId] : undefined);
}

function referenceIcon(item: ChatEntryReference): string {
  if (item.kind === 'directory') return 'i-mingcute-folder-line';
  if (item.kind === 'file') return 'i-mingcute-attachment-line';
  return 'i-mingcute-file-line';
}
</script>

<template>
  <div
    v-if="references.length || attachments.length || imageBlocked"
    class="agent-composer-attachments"
    :class="{ 'is-compact': compact }"
  >
    <div
      v-if="references.length || attachments.length"
      class="agent-composer-chip-list"
      aria-label="待发送的引用与附件"
    >
      <div
        v-for="item in references"
        :key="`ref:${item.workId}:${item.entryId}`"
        class="agent-composer-chip"
        role="group"
        :aria-label="`引用条目 ${item.title}`"
      >
        <span :class="referenceIcon(item)" class="agent-composer-chip-icon size-3.5" aria-hidden="true" />
        <span class="agent-composer-chip-name">{{ item.title }}</span>
        <AppTooltip text="移除引用">
          <AppButton
            type="button"
            icon
            size="xs"
            variant="ghost"
            class="agent-composer-chip-remove"
            :aria-label="`移除引用 ${item.title}`"
            @click="emit('removeReference', item.entryId)"
          >
            <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
      </div>
      <div
        v-for="item in attachments"
        :key="item.localId"
        class="agent-composer-chip"
        :class="{ 'is-image': item.kind === 'image' }"
        role="group"
        :aria-label="`附件 ${item.name}`"
      >
        <img
          v-if="item.kind === 'image' && previewSrc(item)"
          class="agent-composer-thumb"
          :src="previewSrc(item)"
          :alt="item.name"
          decoding="async"
        />
        <span
          v-else
          :class="item.kind === 'image' ? 'i-mingcute-pic-line' : 'i-mingcute-attachment-line'"
          class="agent-composer-chip-icon size-3.5"
          aria-hidden="true"
        />
        <span class="agent-composer-chip-name">{{ item.name }}</span>
        <span class="agent-composer-chip-size">{{ formatAttachmentSize(item.size) }}</span>
        <AppTooltip text="移除附件">
          <AppButton
            type="button"
            icon
            size="xs"
            variant="ghost"
            class="agent-composer-chip-remove"
            :aria-label="`移除附件 ${item.name}`"
            @click="emit('removeAttachment', item.localId)"
          >
            <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
      </div>
    </div>
    <p v-if="imageBlocked" class="agent-composer-image-warning" role="status">
      <span class="i-mingcute-warning-line size-3.5 shrink-0" aria-hidden="true" />
      <span>当前模型不支持图片，请切换支持读图的模型或移除图片附件</span>
    </p>
  </div>
</template>

<style lang="scss">
.agent-composer-attachments {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px 6px;
  border-bottom: 1px solid var(--border-subtle);
}
.agent-composer-attachments.is-compact {
  padding: 2px 0 4px;
  border-bottom: 0;
}
.agent-composer-chip-list {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.agent-composer-chip {
  display: inline-flex;
  max-width: 100%;
  min-width: 0;
  align-items: center;
  gap: 6px;
  padding: 2px 4px 2px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.4;
}
.agent-composer-chip.is-image {
  padding-left: 4px;
}
.agent-composer-thumb {
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  border-radius: var(--radius-control-sm);
  object-fit: cover;
  background: var(--surface-muted);
}
.agent-composer-chip-icon {
  flex-shrink: 0;
  color: var(--muted-foreground);
}
.agent-composer-chip-name {
  min-width: 0;
  max-width: 14rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-composer-chip-size {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}
.agent-composer-chip-remove {
  flex-shrink: 0;
}
.agent-composer-image-warning {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  color: var(--destructive);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
}
</style>

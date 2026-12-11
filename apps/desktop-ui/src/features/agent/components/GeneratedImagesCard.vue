<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, ref, watch } from 'vue';

import {
  formatAttachmentSize,
  type ChatEntryReference,
  type SessionGeneratedImage
} from '@chaptale/agent-host/protocol';
import type { Entry } from '@chaptale/creation/contracts';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppContextMenu, type AppContextMenuItem } from '@/components/AppContextMenu';
import type { AppImagePreviewItem } from '@/components/AppImagePreview';
import { AppTooltip } from '@/components/AppTooltip';
import { useNotificationStore } from '@/features/notifications';
import { useWorkbenchStore } from '@/features/workbench';
import { copyImageBlobToClipboard } from '@/utils/clipboard-image';
import { getDesktopApi, hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { formatGenerationMetaTags, formatImageProviderLabel } from '../images/constants';
import SaveGeneratedImageDialog, { type SaveGeneratedImageTarget } from '../images/SaveGeneratedImageDialog.vue';
import { useImageGenerationStore } from '../images/store';
import { useAgentStore } from '../store';

const props = defineProps<{
  images: readonly SessionGeneratedImage[];
  sessionHandleId: string;
  sessionId?: string | null;
  sessionWorkId?: string | null;
  readonly?: boolean;
}>();

const emit = defineEmits<{
  previewImages: [payload: { items: AppImagePreviewItem[]; index: number }];
}>();

// 单测独立挂载 MessageList 且未安装 Pinia 时保持降级，不中断纯视图渲染。
const hasPinia = Boolean(getCurrentInstance()?.appContext.config.globalProperties.$pinia);
const agent = hasPinia ? useAgentStore() : null;
const imagesStore = hasPinia ? useImageGenerationStore() : null;
const navigation = hasPinia ? useWorkbenchStore() : null;
const notifications = hasPinia ? useNotificationStore() : null;

const loadedUrls = ref<Record<string, string>>({});
const failedIds = ref<Record<string, boolean>>({});
const expandedIds = ref<Record<string, boolean>>({});
const archivedOverrides = ref<Record<string, { entryId: string; title: string }>>({});
const copiedId = ref<string | null>(null);
const loadedBlobs = new Map<string, Blob>();
const loadingIds = new Set<string>();
let disposed = false;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const saveOpen = ref(false);
const saveTarget = ref<SaveGeneratedImageTarget | null>(null);
const savingAttachmentId = ref<string | null>(null);

function revokeUrl(attachmentId: string) {
  loadedBlobs.delete(attachmentId);
  const url = loadedUrls.value[attachmentId];
  if (!url) return;
  URL.revokeObjectURL(url);
  const next = { ...loadedUrls.value };
  delete next[attachmentId];
  loadedUrls.value = next;
}

async function readImageBlob(image: SessionGeneratedImage): Promise<Blob> {
  const cached = loadedBlobs.get(image.attachmentId);
  if (cached) return cached;
  if (!hasDesktopApi()) throw new Error('当前环境无法读取生成图片');
  const read = getDesktopApi().agentHost.readAttachment;
  if (!read) throw new Error('当前环境不支持读取会话附件');
  const bytes = await read({ id: props.sessionHandleId, attachmentId: image.attachmentId });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: image.mimeType || 'image/png' });
}

async function ensurePreview(image: SessionGeneratedImage) {
  const id = image.attachmentId;
  if (loadedUrls.value[id] || failedIds.value[id] || loadingIds.has(id)) return;
  if (!props.sessionHandleId || !hasDesktopApi() || !getDesktopApi().agentHost.readAttachment) return;
  loadingIds.add(id);
  try {
    const blob = await readImageBlob(image);
    if (disposed) return;
    if (!props.images.some(item => item.attachmentId === id)) return;
    loadedBlobs.set(id, blob);
    loadedUrls.value = { ...loadedUrls.value, [id]: URL.createObjectURL(blob) };
  } catch {
    if (!disposed) failedIds.value = { ...failedIds.value, [id]: true };
  } finally {
    loadingIds.delete(id);
  }
}

watch(
  [() => props.images, () => props.sessionHandleId],
  ([list]) => {
    const active = new Set(list.map(item => item.attachmentId));
    for (const id of Object.keys(loadedUrls.value)) {
      if (!active.has(id)) revokeUrl(id);
    }
    for (const image of list) void ensurePreview(image);
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  disposed = true;
  if (copiedTimer) clearTimeout(copiedTimer);
  loadedBlobs.clear();
  for (const url of Object.values(loadedUrls.value)) URL.revokeObjectURL(url);
  loadedUrls.value = {};
});

function archivedEntryId(image: SessionGeneratedImage): string | undefined {
  return image.archivedEntryId ?? archivedOverrides.value[image.attachmentId]?.entryId;
}

async function copyImage(image: SessionGeneratedImage) {
  try {
    const blob = await readImageBlob(image);
    await copyImageBlobToClipboard(blob);
    copiedId.value = image.attachmentId;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      if (copiedId.value === image.attachmentId) copiedId.value = null;
    }, 1800);
  } catch (cause) {
    notifications?.error('复制图片失败', toErrorMessage(cause));
  }
}

function archivedReference(image: SessionGeneratedImage): ChatEntryReference | null {
  const entryId = archivedEntryId(image);
  if (!entryId || !props.sessionWorkId) return null;
  return {
    workId: props.sessionWorkId,
    entryId,
    kind: 'file',
    section: 'resource',
    title: image.fileName
  };
}

function canOpenArchived(image: SessionGeneratedImage): boolean {
  const refItem = archivedReference(image);
  if (!refItem || !agent) return false;
  return agent.canOpenReference(refItem, props.sessionId ?? null);
}

function openArchived(image: SessionGeneratedImage) {
  const refItem = archivedReference(image);
  if (!refItem || !agent) return;
  void agent.openReference(refItem, props.sessionId ?? null);
}

const saveDisabledReason = computed<string | undefined>(() => {
  if (props.readonly) return '只读历史不能执行归档操作';
  if (!props.sessionWorkId) return '请先将本会话归属到一部作品后再保存到资料树';
  if (!props.sessionId) return '会话尚未落盘，暂不可归档';
  return undefined;
});

function openSaveDialog(image: SessionGeneratedImage) {
  if (saveDisabledReason.value || !props.sessionWorkId || !props.sessionId) return;
  savingAttachmentId.value = image.attachmentId;
  saveTarget.value = {
    workId: props.sessionWorkId,
    defaultFileName: image.fileName,
    mimeType: image.mimeType,
    source: {
      kind: 'session',
      sessionId: props.sessionId,
      attachmentId: image.attachmentId
    }
  };
  saveOpen.value = true;
}

function handleSaved(entry: Entry) {
  if (savingAttachmentId.value) {
    archivedOverrides.value = {
      ...archivedOverrides.value,
      [savingAttachmentId.value]: { entryId: entry.id, title: entry.title }
    };
  }
}

function toggleDetails(attachmentId: string) {
  expandedIds.value = { ...expandedIds.value, [attachmentId]: !expandedIds.value[attachmentId] };
}

function regenerate(image: SessionGeneratedImage) {
  if (!imagesStore || !navigation) return;
  imagesStore.requestPrefillFromGeneration(image.generation);
  navigation.openImages();
}

function openLightbox(index: number) {
  const items: AppImagePreviewItem[] = props.images.map(image => ({
    id: image.attachmentId,
    alt: image.fileName,
    thumbnailSrc: loadedUrls.value[image.attachmentId] ?? '',
    loadOriginal: () => readImageBlob(image)
  }));
  emit('previewImages', { items, index });
}

function imageMenuItems(image: SessionGeneratedImage): AppContextMenuItem[] {
  const items: AppContextMenuItem[] = [
    { id: 'preview', label: '查看大图', icon: 'i-mingcute-zoom-in-line' },
    { id: 'copy', label: '复制图片', icon: 'i-mingcute-copy-2-line' }
  ];
  if (archivedEntryId(image)) {
    if (canOpenArchived(image)) {
      items.push({
        id: 'open-archived',
        label: '在资料树中查看',
        icon: 'i-mingcute-folder-open-line',
        separatorBefore: true
      });
    }
  } else {
    items.push({
      id: 'save',
      label: '保存到资料树',
      icon: 'i-mingcute-save-2-line',
      disabled: Boolean(saveDisabledReason.value),
      separatorBefore: true
    });
  }
  if (hasPinia) {
    items.push({
      id: 'regenerate',
      label: '以此参数再生成',
      icon: 'i-mingcute-refresh-2-line',
      separatorBefore: true
    });
  }
  items.push({
    id: 'toggle-details',
    label: expandedIds.value[image.attachmentId] ? '收起参数' : '参数详情',
    icon: 'i-mingcute-information-line',
    separatorBefore: !hasPinia
  });
  return items;
}

function handleMenuSelect(image: SessionGeneratedImage, index: number, id: string) {
  if (id === 'preview') openLightbox(index);
  else if (id === 'copy') void copyImage(image);
  else if (id === 'open-archived') openArchived(image);
  else if (id === 'save') openSaveDialog(image);
  else if (id === 'regenerate') regenerate(image);
  else if (id === 'toggle-details') toggleDetails(image.attachmentId);
}

function extraParamSummary(image: SessionGeneratedImage): string {
  const params = image.generation.params;
  if (!params) return '';
  const parts: string[] = [];
  if (params.steps !== undefined) parts.push(`Steps ${params.steps}`);
  if (params.cfgScale !== undefined) parts.push(`CFG ${params.cfgScale}`);
  if (params.samplerName) parts.push(params.samplerName);
  if (params.denoisingStrength !== undefined) parts.push(`重绘 ${params.denoisingStrength}`);
  return parts.join(' · ');
}
</script>

<template>
  <section
    v-if="props.images.length"
    class="agent-generated-gallery"
    :class="{ 'is-multi': props.images.length > 1 }"
    aria-label="生成的图片"
  >
    <article v-for="(image, index) in props.images" :key="image.attachmentId" class="agent-generated-card">
      <AppContextMenu :items="imageMenuItems(image)" @select="handleMenuSelect(image, index, $event)">
        <button
          type="button"
          class="agent-generated-preview"
          :aria-label="`查看大图 ${image.fileName}`"
          @click="openLightbox(index)"
        >
          <img
            v-if="loadedUrls[image.attachmentId]"
            class="agent-generated-thumb"
            :src="loadedUrls[image.attachmentId]"
            :alt="image.fileName"
            decoding="async"
          />
          <span v-else class="agent-generated-placeholder">
            <span class="i-mingcute-pic-line size-6" aria-hidden="true" />
            <span>{{ failedIds[image.attachmentId] ? '图片读取失败' : '正在加载预览…' }}</span>
          </span>
        </button>
      </AppContextMenu>

      <div class="agent-generated-body">
        <div class="agent-generated-meta">
          <span v-for="tag in formatGenerationMetaTags(image.generation)" :key="tag" class="agent-generated-tag">
            {{ tag }}
          </span>
          <span class="agent-generated-size">{{ formatAttachmentSize(image.size) }}</span>
        </div>

        <div class="agent-generated-actions">
          <div class="agent-generated-secondary">
            <AppButton type="button" size="xs" variant="ghost" @click="copyImage(image)">
              {{ copiedId === image.attachmentId ? '已复制' : '复制图片' }}
            </AppButton>
            <AppButton
              type="button"
              size="xs"
              variant="ghost"
              :aria-expanded="Boolean(expandedIds[image.attachmentId])"
              @click="toggleDetails(image.attachmentId)"
            >
              {{ expandedIds[image.attachmentId] ? '收起参数' : '参数详情' }}
            </AppButton>
            <AppButton v-if="hasPinia" type="button" size="xs" variant="ghost" @click="regenerate(image)">
              以此参数再生成
            </AppButton>
          </div>

          <div class="agent-generated-archive">
            <template v-if="archivedEntryId(image)">
              <AppBadge>已保存至资料树</AppBadge>
              <AppButton
                v-if="canOpenArchived(image)"
                type="button"
                size="xs"
                variant="ghost"
                @click="openArchived(image)"
              >
                查看
              </AppButton>
            </template>
            <AppTooltip v-else :text="saveDisabledReason">
              <AppButton
                type="button"
                size="xs"
                variant="outline"
                :disabled="Boolean(saveDisabledReason)"
                @click="openSaveDialog(image)"
              >
                保存到资料树
              </AppButton>
            </AppTooltip>
          </div>
        </div>

        <dl v-if="expandedIds[image.attachmentId]" class="agent-generated-details">
          <div>
            <dt>提示词</dt>
            <dd>{{ image.generation.prompt }}</dd>
          </div>
          <div v-if="image.generation.negativePrompt">
            <dt>负向提示词</dt>
            <dd>{{ image.generation.negativePrompt }}</dd>
          </div>
          <div>
            <dt>接口与模型</dt>
            <dd>
              {{ formatImageProviderLabel(image.generation.provider) }} · {{ image.generation.model }}
              <template v-if="extraParamSummary(image)"> · {{ extraParamSummary(image) }}</template>
            </dd>
          </div>
          <div v-if="image.generation.references.length">
            <dt>参考图</dt>
            <dd>{{ image.generation.references.map(refItem => refItem.label).join('、') }}</dd>
          </div>
        </dl>
      </div>
    </article>

    <SaveGeneratedImageDialog v-if="hasPinia" v-model:open="saveOpen" :target="saveTarget" @saved="handleSaved" />
  </section>
</template>

<style scoped lang="scss">
.agent-generated-gallery {
  display: grid;
  grid-template-columns: minmax(0, 22rem);
  gap: 10px;
  margin-block: 6px 8px;
}

.agent-generated-gallery.is-multi {
  grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
}

.agent-generated-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-overlay);
  background: var(--surface);
}

.agent-generated-preview {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-muted);
  cursor: pointer;
}

.agent-generated-preview:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}

.agent-generated-thumb {
  display: block;
  width: 100%;
  max-height: 18rem;
  object-fit: contain;
  background: var(--surface-muted);
}

.agent-generated-placeholder {
  display: flex;
  height: 10rem;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}

.agent-generated-body {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
}

.agent-generated-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  font-variant-numeric: tabular-nums;
}

.agent-generated-tag {
  padding: 1px 6px;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
  color: var(--foreground);
}

.agent-generated-size {
  margin-left: auto;
}

.agent-generated-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.agent-generated-secondary,
.agent-generated-archive {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.agent-generated-details {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
}

.agent-generated-details > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.agent-generated-details dt {
  color: var(--muted-foreground);
  font-weight: 500;
}

.agent-generated-details dd {
  margin: 0;
  color: var(--foreground);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>

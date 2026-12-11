<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import {
  formatAttachmentSize,
  type ChatEntryReference,
  type StagedGeneratedImage
} from '@chaptale/agent-host/protocol';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppContextMenu, type AppContextMenuItem } from '@/components/AppContextMenu';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppImageLightbox, type AppImagePreviewItem } from '@/components/AppImagePreview';
import { AppTooltip } from '@/components/AppTooltip';
import { copyImageBlobToClipboard } from '@/utils/clipboard-image';
import { getDesktopApi, hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { useAgentStore } from '../store';
import { formatGenerationMetaTags, truncatePrompt } from './constants';
import SaveGeneratedImageDialog, { type SaveGeneratedImageTarget } from './SaveGeneratedImageDialog.vue';
import { useImageGenerationStore } from './store';

const props = defineProps<{
  workId: string;
}>();

const agent = useAgentStore();
const images = useImageGenerationStore();

const items = computed(() => images.stagedForWork(props.workId));
const unarchivedCount = computed(() => items.value.filter(item => !item.archivedEntryId).length);

const loadedUrls = ref<Record<string, string>>({});
const failedIds = ref<Record<string, boolean>>({});
const loadedBlobs = new Map<string, Blob>();
const loadingIds = new Set<string>();
const error = ref('');
const copiedId = ref<string | null>(null);
const lightboxIndex = ref<number | null>(null);
const saveOpen = ref(false);
const saveTarget = ref<SaveGeneratedImageTarget | null>(null);
const confirmClearOpen = ref(false);
const clearing = ref(false);
let disposed = false;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

function revokeUrl(imageId: string) {
  loadedBlobs.delete(imageId);
  const url = loadedUrls.value[imageId];
  if (!url) return;
  URL.revokeObjectURL(url);
  const next = { ...loadedUrls.value };
  delete next[imageId];
  loadedUrls.value = next;
}

async function readStagedBlob(item: StagedGeneratedImage): Promise<Blob> {
  const cached = loadedBlobs.get(item.id);
  if (cached) return cached;
  if (!hasDesktopApi()) throw new Error('当前环境无法读取暂存图片');
  const read = getDesktopApi().agentHost.readStagedImage;
  if (!read) throw new Error('当前环境不支持读取暂存图片');
  const bytes = await read({ workId: item.workId, imageId: item.id });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: item.mimeType || 'image/png' });
}

async function ensurePreview(item: StagedGeneratedImage) {
  const id = item.id;
  if (loadedUrls.value[id] || failedIds.value[id] || loadingIds.has(id)) return;
  if (!hasDesktopApi() || !getDesktopApi().agentHost.readStagedImage) return;
  loadingIds.add(id);
  try {
    const blob = await readStagedBlob(item);
    if (disposed) return;
    if (!items.value.some(candidate => candidate.id === id)) return;
    loadedBlobs.set(id, blob);
    loadedUrls.value = { ...loadedUrls.value, [id]: URL.createObjectURL(blob) };
  } catch {
    if (!disposed) failedIds.value = { ...failedIds.value, [id]: true };
  } finally {
    loadingIds.delete(id);
  }
}

watch(
  [items, () => props.workId],
  ([list]) => {
    const active = new Set(list.map(item => item.id));
    for (const id of Object.keys(loadedUrls.value)) {
      if (!active.has(id)) revokeUrl(id);
    }
    for (const item of list) void ensurePreview(item);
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

const lightboxItems = computed<AppImagePreviewItem[]>(() =>
  items.value.map(item => ({
    id: item.id,
    alt: item.fileName,
    thumbnailSrc: loadedUrls.value[item.id] ?? '',
    loadOriginal: () => readStagedBlob(item)
  }))
);

function openSaveDialog(item: StagedGeneratedImage) {
  saveTarget.value = {
    workId: item.workId,
    defaultFileName: item.fileName,
    mimeType: item.mimeType,
    source: { kind: 'staged', imageId: item.id }
  };
  saveOpen.value = true;
}

function archivedReference(item: StagedGeneratedImage): ChatEntryReference | null {
  if (!item.archivedEntryId) return null;
  return {
    workId: item.workId,
    entryId: item.archivedEntryId,
    kind: 'file',
    section: 'resource',
    title: item.fileName
  };
}

function canOpenArchived(item: StagedGeneratedImage): boolean {
  const refItem = archivedReference(item);
  return Boolean(refItem && agent.canOpenReference(refItem, null));
}

function openArchived(item: StagedGeneratedImage) {
  const refItem = archivedReference(item);
  if (refItem) void agent.openReference(refItem, null);
}

async function copyImage(item: StagedGeneratedImage) {
  error.value = '';
  try {
    const blob = await readStagedBlob(item);
    await copyImageBlobToClipboard(blob);
    copiedId.value = item.id;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      if (copiedId.value === item.id) copiedId.value = null;
    }, 1800);
  } catch (cause) {
    error.value = toErrorMessage(cause);
  }
}

function imageMenuItems(item: StagedGeneratedImage): AppContextMenuItem[] {
  const menu: AppContextMenuItem[] = [
    { id: 'preview', label: '查看大图', icon: 'i-mingcute-zoom-in-line' },
    { id: 'copy', label: '复制图片', icon: 'i-mingcute-copy-2-line' }
  ];
  if (item.archivedEntryId) {
    if (canOpenArchived(item)) {
      menu.push({
        id: 'open-archived',
        label: '在资料树中查看',
        icon: 'i-mingcute-folder-open-line',
        separatorBefore: true
      });
    }
  } else {
    menu.push({
      id: 'save',
      label: '保存到资料树',
      icon: 'i-mingcute-save-2-line',
      separatorBefore: true
    });
  }
  menu.push(
    { id: 'regenerate', label: '以此参数再生成', icon: 'i-mingcute-refresh-2-line', separatorBefore: true },
    {
      id: 'open-external',
      label: '用系统程序打开',
      icon: 'i-mingcute-external-link-line',
      disabled: !hasDesktopApi()
    },
    { id: 'delete', label: '删除暂存图', icon: 'i-mingcute-delete-2-line', separatorBefore: true, danger: true }
  );
  return menu;
}

function handleMenuSelect(item: StagedGeneratedImage, index: number, id: string) {
  if (id === 'preview') lightboxIndex.value = index;
  else if (id === 'copy') void copyImage(item);
  else if (id === 'open-archived') openArchived(item);
  else if (id === 'save') openSaveDialog(item);
  else if (id === 'regenerate') reuseParameters(item);
  else if (id === 'open-external') void openExternal(item);
  else if (id === 'delete') void removeItem(item);
}

function reuseParameters(item: StagedGeneratedImage) {
  images.requestPrefillFromGeneration(item.generation);
}

async function openExternal(item: StagedGeneratedImage) {
  if (!hasDesktopApi()) return;
  const opener = getDesktopApi().agentHost.openStagedImage;
  if (!opener) return;
  error.value = '';
  try {
    await opener({ workId: item.workId, imageId: item.id });
  } catch (cause) {
    error.value = toErrorMessage(cause);
  }
}

async function removeItem(item: StagedGeneratedImage) {
  error.value = '';
  try {
    await images.deleteStaged(item.workId, item.id);
  } catch (cause) {
    error.value = toErrorMessage(cause);
  }
}

async function confirmClearUnarchived() {
  if (clearing.value) return;
  clearing.value = true;
  error.value = '';
  try {
    await images.clearUnarchived(props.workId);
  } catch (cause) {
    error.value = toErrorMessage(cause);
  } finally {
    clearing.value = false;
  }
}
</script>

<template>
  <section class="image-staging-section" aria-label="暂存画廊">
    <div class="image-staging-header">
      <div class="image-staging-title-row">
        <span class="image-staging-title">暂存画廊</span>
        <AppBadge v-if="items.length > 0">{{ items.length }}</AppBadge>
      </div>
      <AppButton
        v-if="unarchivedCount > 0"
        type="button"
        size="xs"
        variant="ghost"
        :disabled="clearing"
        @click="confirmClearOpen = true"
      >
        清理未归档
      </AppButton>
    </div>

    <p v-if="error" role="alert" class="agent-error image-staging-error">{{ error }}</p>

    <p v-if="items.length === 0" class="image-staging-empty">
      手动生成的图片会暂存在本机（不进入作品包），满意后再保存到作品资料树。
    </p>

    <div v-else class="image-staging-grid">
      <article v-for="(item, index) in items" :key="item.id" class="image-staging-card">
        <AppContextMenu :items="imageMenuItems(item)" @select="handleMenuSelect(item, index, $event)">
          <button
            type="button"
            class="image-staging-preview"
            :aria-label="`查看大图 ${item.fileName}`"
            @click="lightboxIndex = index"
          >
            <img
              v-if="loadedUrls[item.id]"
              class="image-staging-thumb"
              :src="loadedUrls[item.id]"
              :alt="item.fileName"
              decoding="async"
            />
            <span v-else class="image-staging-placeholder">
              <span class="i-mingcute-pic-line size-5" aria-hidden="true" />
              <span>{{ failedIds[item.id] ? '读取失败' : '加载中…' }}</span>
            </span>
          </button>
        </AppContextMenu>

        <div class="image-staging-body">
          <p class="image-staging-prompt" :title="item.generation.prompt">
            {{ truncatePrompt(item.generation.prompt, 48) }}
          </p>

          <div class="image-staging-meta">
            <span v-for="tag in formatGenerationMetaTags(item.generation)" :key="tag" class="image-staging-tag">
              {{ tag }}
            </span>
            <span class="image-staging-size">{{ formatAttachmentSize(item.size) }}</span>
          </div>

          <div class="image-staging-actions">
            <div class="image-staging-archive">
              <template v-if="item.archivedEntryId">
                <AppBadge>已归档</AppBadge>
                <AppButton
                  v-if="canOpenArchived(item)"
                  type="button"
                  size="xs"
                  variant="ghost"
                  @click="openArchived(item)"
                >
                  查看
                </AppButton>
              </template>
              <AppButton v-else type="button" size="xs" variant="outline" @click="openSaveDialog(item)">
                保存到资料树
              </AppButton>
            </div>

            <div class="image-staging-tools">
              <AppTooltip :text="copiedId === item.id ? '已复制' : '复制图片'">
                <AppButton type="button" icon size="xs" variant="ghost" aria-label="复制图片" @click="copyImage(item)">
                  <span
                    :class="copiedId === item.id ? 'i-mingcute-check-line' : 'i-mingcute-copy-2-line'"
                    class="size-3.5"
                    aria-hidden="true"
                  />
                </AppButton>
              </AppTooltip>
              <AppTooltip text="以此参数再生成">
                <AppButton
                  type="button"
                  icon
                  size="xs"
                  variant="ghost"
                  aria-label="以此参数再生成"
                  @click="reuseParameters(item)"
                >
                  <span class="i-mingcute-refresh-2-line size-3.5" aria-hidden="true" />
                </AppButton>
              </AppTooltip>
              <AppTooltip text="用系统程序打开">
                <AppButton
                  type="button"
                  icon
                  size="xs"
                  variant="ghost"
                  aria-label="用系统程序打开"
                  :disabled="!hasDesktopApi()"
                  @click="openExternal(item)"
                >
                  <span class="i-mingcute-external-link-line size-3.5" aria-hidden="true" />
                </AppButton>
              </AppTooltip>
              <AppTooltip text="删除暂存图">
                <AppButton
                  type="button"
                  icon
                  size="xs"
                  variant="ghost"
                  :aria-label="`删除 ${item.fileName}`"
                  @click="removeItem(item)"
                >
                  <span class="i-mingcute-delete-2-line size-3.5" aria-hidden="true" />
                </AppButton>
              </AppTooltip>
            </div>
          </div>
        </div>
      </article>
    </div>

    <AppImageLightbox v-model:active-index="lightboxIndex" :items="lightboxItems" />
    <SaveGeneratedImageDialog v-model:open="saveOpen" :target="saveTarget" />
    <AppAlertDialog
      v-model:open="confirmClearOpen"
      title="清理未归档的暂存图片？"
      :description="`将删除本作品中 ${unarchivedCount} 张未保存到资料树的暂存图片，此操作不可撤销。已归档到资料树的图片不受影响。`"
      confirm-label="确认清理"
      @confirm="confirmClearUnarchived"
    />
  </section>
</template>

<style scoped lang="scss">
.image-staging-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
}

.image-staging-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.image-staging-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.image-staging-title {
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 600;
}

.image-staging-error {
  margin: 0;
}

.image-staging-empty {
  margin: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.55;
}

.image-staging-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr));
  gap: 10px;
}

.image-staging-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-overlay);
  background: var(--surface);
}

.image-staging-preview {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-muted);
  cursor: pointer;
}

.image-staging-preview:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}

.image-staging-thumb {
  display: block;
  width: 100%;
  height: 10.5rem;
  object-fit: contain;
  background: var(--surface-muted);
}

.image-staging-placeholder {
  display: flex;
  height: 8rem;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}

.image-staging-body {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
}

.image-staging-prompt {
  margin: 0;
  color: var(--foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.image-staging-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  font-variant-numeric: tabular-nums;
}

.image-staging-tag {
  padding: 1px 5px;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
  color: var(--foreground);
}

.image-staging-size {
  margin-left: auto;
}

.image-staging-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 2px;
}

.image-staging-archive,
.image-staging-tools {
  display: flex;
  align-items: center;
  gap: 4px;
}
</style>

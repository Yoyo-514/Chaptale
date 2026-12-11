<script setup lang="ts">
import {
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  VisuallyHidden
} from 'reka-ui';
import { computed, onBeforeUnmount, ref, useSlots, watch } from 'vue';

import { AppContextMenu, type AppContextMenuItem } from '@/components/AppContextMenu';
import { provideOverlayLayer } from '@/composables';
import { copyImageBlobToClipboard } from '@/utils/clipboard-image';

import AppImageLightboxFilmstrip from './AppImageLightboxFilmstrip.vue';
import type { AppImagePreviewItem } from './types';
import { useImageZoom } from './useImageZoom';
import { useOriginalImage } from './useOriginalImage';

const props = withDefaults(
  defineProps<{
    items: AppImagePreviewItem[];
    asideAvailable?: boolean;
    asideLabel?: string;
    defaultAsideOpen?: boolean;
  }>(),
  {
    asideAvailable: undefined,
    asideLabel: '图片信息',
    defaultAsideOpen: false
  }
);

const activeIndex = defineModel<number | null>('activeIndex', { required: true });
provideOverlayLayer('modal-control');
const slots = useSlots();
const hasAside = computed(() => props.asideAvailable !== false && Boolean(slots.aside));
const asideOpen = ref(props.defaultAsideOpen);

// activeIndex 同时承担打开状态和选中项；统一校验可避免列表异步变化后渲染不存在的图片。
const isOpen = computed(
  () => activeIndex.value !== null && activeIndex.value >= 0 && activeIndex.value < props.items.length
);
const currentItem = computed(() => (isOpen.value ? props.items[activeIndex.value!] : undefined));
const adjacentItems = computed(() => {
  if (!isOpen.value || props.items.length <= 1) {
    return [];
  }

  const index = activeIndex.value!;
  const previous = props.items[(index - 1 + props.items.length) % props.items.length]!;
  const next = props.items[(index + 1) % props.items.length]!;

  // 两张图片时前后邻项相同；按 id 去重，避免重复预加载。
  return previous.id === next.id ? [previous] : [previous, next];
});
const { originalSrc, currentBlob, isLoading, errorMessage } = useOriginalImage(currentItem, adjacentItems);
const copying = ref(false);
const copyState = ref<'idle' | 'copied' | 'error'>('idle');
let copyTimer: ReturnType<typeof setTimeout> | null = null;

function resetCopyState() {
  if (copyTimer) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
  copyState.value = 'idle';
}

async function copyCurrentImage() {
  const item = currentItem.value;
  if (!item || copying.value) return;
  copying.value = true;
  try {
    const blob = currentBlob.value ?? (await item.loadOriginal());
    await copyImageBlobToClipboard(blob);
    copyState.value = 'copied';
  } catch {
    copyState.value = 'error';
  } finally {
    copying.value = false;
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyState.value = 'idle';
      copyTimer = null;
    }, 1800);
  }
}

const copyButtonLabel = computed(() => {
  if (copyState.value === 'copied') return '已复制图片';
  if (copyState.value === 'error') return '复制图片失败';
  return '复制图片';
});

const viewportRef = ref<HTMLElement | null>(null);
const imageRef = ref<HTMLImageElement | null>(null);
const {
  scale: zoomScale,
  isZoomed,
  isPanning,
  imageStyle,
  zoomIn,
  zoomOut,
  reset: resetZoom,
  onWheel: onZoomWheel,
  onDoubleClick: onZoomDoubleClick,
  onPointerDown: onZoomPointerDown,
  onPointerMove: onZoomPointerMove,
  onPointerUp: onZoomPointerUp,
  onKeydown: onZoomKeydown
} = useImageZoom({ viewportRef, imageRef, resetKey: activeIndex });
const zoomPercentage = computed(() => `${Math.round(zoomScale.value * 100)}%`);

const contextMenuItems = computed<AppContextMenuItem[]>(() => [
  {
    id: 'copy-image',
    label: '复制图片',
    icon: 'i-mingcute-copy-2-line',
    disabled: !currentItem.value || isLoading.value || copying.value
  },
  { id: 'zoom-in', label: '放大', icon: 'i-mingcute-zoom-in-line', separatorBefore: true },
  { id: 'zoom-out', label: '缩小', icon: 'i-mingcute-zoom-out-line' },
  { id: 'zoom-reset', label: '重置缩放', disabled: !isZoomed.value },
  ...(hasAside.value
    ? [
        {
          id: 'toggle-aside',
          label: asideOpen.value ? `收起${props.asideLabel}` : `查看${props.asideLabel}`,
          icon: 'i-mingcute-information-line',
          separatorBefore: true
        }
      ]
    : [])
]);

function handleContextAction(id: string) {
  if (id === 'copy-image') void copyCurrentImage();
  else if (id === 'zoom-in') zoomIn();
  else if (id === 'zoom-out') zoomOut();
  else if (id === 'zoom-reset') resetZoom();
  else if (id === 'toggle-aside' && hasAside.value) asideOpen.value = !asideOpen.value;
}

function close() {
  activeIndex.value = null;
}

function markOriginalRenderFailed() {
  errorMessage.value = '原图解码失败';
}

function move(step: number) {
  if (!isOpen.value || props.items.length <= 1) {
    return;
  }

  // 取模让键盘和按钮导航在首尾之间循环，不需要为两个方向维护独立边界分支。
  activeIndex.value = (activeIndex.value! + step + props.items.length) % props.items.length;
}

// 打开状态下图片列表缩短导致索引越界时，直接关闭而不是停留在无效状态。
watch(
  () => props.items.length,
  length => {
    if (activeIndex.value !== null && activeIndex.value >= length) {
      close();
    }
  }
);

watch(isOpen, open => {
  if (open) {
    asideOpen.value = props.defaultAsideOpen;
  }
});

watch(hasAside, available => {
  if (!available) asideOpen.value = false;
});

watch(currentItem, () => {
  resetCopyState();
});

onBeforeUnmount(() => {
  resetCopyState();
});
</script>

<template>
  <DialogRoot :open="isOpen" @update:open="open => !open && close()">
    <DialogPortal>
      <DialogOverlay class="app-image-lightbox-overlay" data-slot="app-image-lightbox-overlay" />
      <DialogContent
        class="app-image-lightbox"
        data-slot="app-image-lightbox"
        @click.self="close"
        @keydown.left.prevent="move(-1)"
        @keydown.right.prevent="move(1)"
        @keydown="onZoomKeydown"
      >
        <VisuallyHidden>
          <DialogTitle>{{ currentItem?.alt || '图片预览' }}</DialogTitle>
          <DialogDescription>使用左右方向键、箭头按钮或底部缩略图切换图片</DialogDescription>
        </VisuallyHidden>

        <div class="app-image-lightbox-counter" aria-live="polite">
          {{ (activeIndex ?? 0) + 1 }} / {{ props.items.length }}
        </div>

        <div class="app-image-lightbox-top-actions">
          <button
            class="app-image-lightbox-button"
            type="button"
            :aria-label="copyButtonLabel"
            :title="copyButtonLabel"
            :disabled="!currentItem || isLoading || copying"
            @click="copyCurrentImage"
          >
            <span
              :class="copyState === 'copied' ? 'i-mingcute-check-line' : 'i-mingcute-copy-2-line'"
              class="size-5"
              aria-hidden="true"
            />
          </button>
          <button
            v-if="hasAside"
            class="app-image-lightbox-button"
            :class="{ 'app-image-lightbox-button-active': asideOpen }"
            type="button"
            :aria-label="asideOpen ? `收起${props.asideLabel}` : `查看${props.asideLabel}`"
            :aria-pressed="asideOpen"
            @click="asideOpen = !asideOpen"
          >
            <span class="i-mingcute-information-line size-5" aria-hidden="true" />
          </button>
          <button class="app-image-lightbox-button" type="button" aria-label="关闭预览" @click="close">
            <span class="i-mingcute-close-line size-5" aria-hidden="true" />
          </button>
        </div>

        <div class="app-image-lightbox-stage" @click.self="close">
          <div class="app-image-lightbox-canvas" @click.self="close">
            <button
              v-if="props.items.length > 1"
              class="app-image-lightbox-button"
              type="button"
              aria-label="上一张图片"
              @click="move(-1)"
            >
              <span class="i-mingcute-left-line size-5" aria-hidden="true" />
            </button>

            <AppContextMenu :items="contextMenuItems" @select="handleContextAction">
              <div class="app-image-lightbox-context-area" @click.self="close">
                <div
                  ref="viewportRef"
                  class="app-image-lightbox-viewport"
                  @click.self="close"
                  @wheel.prevent="onZoomWheel"
                >
                  <span v-if="isLoading" class="app-image-lightbox-hint">正在加载原图...</span>
                  <span v-else-if="errorMessage" class="app-image-lightbox-hint app-image-lightbox-error">
                    {{ errorMessage }}
                  </span>
                  <img
                    v-else-if="originalSrc"
                    ref="imageRef"
                    :class="[
                      'app-image-lightbox-image',
                      isZoomed && 'app-image-lightbox-image-pannable',
                      isPanning && 'app-image-lightbox-image-panning'
                    ]"
                    :src="originalSrc"
                    :alt="currentItem?.alt"
                    :style="imageStyle"
                    decoding="async"
                    draggable="false"
                    @error="markOriginalRenderFailed"
                    @dblclick="onZoomDoubleClick"
                    @pointerdown="onZoomPointerDown"
                    @pointermove="onZoomPointerMove"
                    @pointerup="onZoomPointerUp"
                    @pointercancel="onZoomPointerUp"
                  />
                </div>
              </div>
            </AppContextMenu>

            <button
              v-if="props.items.length > 1"
              class="app-image-lightbox-button"
              type="button"
              aria-label="下一张图片"
              @click="move(1)"
            >
              <span class="i-mingcute-right-line size-5" aria-hidden="true" />
            </button>
          </div>

          <aside
            v-if="hasAside && asideOpen"
            class="app-image-lightbox-aside"
            :aria-label="props.asideLabel"
            @click.stop
            @keydown.left.stop
            @keydown.right.stop
          >
            <slot name="aside" />
          </aside>
        </div>

        <footer class="app-image-lightbox-footer" @click.self="close">
          <div class="app-image-lightbox-controls">
            <button class="app-image-lightbox-tool" type="button" aria-label="缩小" @click="zoomOut">
              <span class="i-mingcute-zoom-out-line size-4" aria-hidden="true" />
            </button>
            <button
              class="app-image-lightbox-tool app-image-lightbox-zoom-value"
              type="button"
              aria-label="重置缩放"
              title="重置缩放"
              @click="resetZoom"
            >
              {{ zoomPercentage }}
            </button>
            <button class="app-image-lightbox-tool" type="button" aria-label="放大" @click="zoomIn">
              <span class="i-mingcute-zoom-in-line size-4" aria-hidden="true" />
            </button>
          </div>
          <AppImageLightboxFilmstrip
            v-if="props.items.length > 1"
            :items="props.items"
            :active-index="activeIndex"
            @select="index => (activeIndex = index)"
          />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style lang="scss">
.app-image-lightbox-overlay {
  @apply fixed inset-0 z-$z-modal-backdrop;

  background: rgb(0 0 0 / 0.82);
}

.app-image-lightbox {
  @apply fixed inset-0 z-$z-modal flex flex-col outline-none;
}

.app-image-lightbox-button {
  @apply flex-center size-10 shrink-0 cursor-pointer rounded-$radius-pill border-0 p-0 outline-none transition-colors duration-150;

  background: var(--media-overlay-control-background);
  color: var(--media-overlay-control-foreground);
}

.app-image-lightbox-button:hover {
  background: var(--media-overlay-control-background-hover);
  color: var(--media-overlay-control-foreground-strong);
}

.app-image-lightbox-button:focus-visible {
  box-shadow: var(--media-overlay-focus-shadow);
}

.app-image-lightbox-button:disabled {
  @apply cursor-not-allowed opacity-50;
}

.app-image-lightbox-top-actions {
  @apply absolute right-4 top-4 z-$z-modal-control flex items-center gap-2;
}

.app-image-lightbox-button-active {
  background: var(--media-overlay-control-background-hover);
  color: var(--media-overlay-control-foreground-strong);
  box-shadow: var(--media-overlay-focus-shadow);
}

.app-image-lightbox-stage {
  @apply flex min-h-0 flex-1 items-stretch justify-center gap-4 px-4 pt-16;
}

.app-image-lightbox-canvas {
  @apply flex min-h-0 min-w-0 flex-1 items-center justify-center gap-4;
}

.app-image-lightbox-aside {
  @apply flex w-80 max-w-full shrink-0 flex-col overflow-y-auto rounded-$radius-overlay border p-4;

  max-height: 100%;
  background: var(--popover);
  border-color: var(--border-subtle);
  color: var(--foreground);
}

.app-image-lightbox-context-area {
  @apply flex min-h-0 min-w-0 flex-1 self-stretch;
}

.app-image-lightbox-viewport {
  @apply flex min-h-0 min-w-0 flex-1 items-center justify-center self-stretch;
}

.app-image-lightbox-image {
  @apply max-h-full max-w-full object-contain;

  box-shadow: var(--media-overlay-image-shadow);
}

.app-image-lightbox-image-pannable {
  cursor: grab;
}

.app-image-lightbox-image-panning {
  cursor: grabbing;
}

.app-image-lightbox-hint {
  @apply px-6 text-center text-sm;

  color: rgb(255 255 255 / 0.82);
}

.app-image-lightbox-error {
  color: var(--destructive-foreground);
}

.app-image-lightbox-footer {
  @apply flex shrink-0 flex-col items-center gap-2 px-4 pb-4 pt-3;
}

.app-image-lightbox-controls {
  @apply flex items-center gap-1.5;
}

.app-image-lightbox-tool {
  @apply flex-center h-7 min-w-7 cursor-pointer rounded-$radius-pill border-0 p-0 px-1.5 text-xs outline-none transition-colors duration-150;

  background: var(--media-overlay-control-background);
  color: var(--media-overlay-control-foreground);
}

.app-image-lightbox-tool:hover {
  background: var(--media-overlay-control-background-hover);
  color: var(--media-overlay-control-foreground-strong);
}

.app-image-lightbox-tool:focus-visible {
  box-shadow: var(--media-overlay-focus-shadow);
}

.app-image-lightbox-zoom-value {
  @apply min-w-12 tabular-nums;
}

.app-image-lightbox-counter {
  @apply absolute left-1/2 top-4 z-$z-modal-control -translate-x-1/2 rounded-$radius-pill px-3 py-1.5 text-xs;

  background: var(--media-overlay-control-background);
  color: var(--media-overlay-control-foreground);
}
</style>

<script setup lang="ts">
import { watch } from 'vue';

import { AppButton } from '@/components/AppButton';
import { AppTooltip } from '@/components/AppTooltip';
import { useSettingsStore } from '@/features/settings';
import { hasDesktopApi } from '@/utils/desktop-api';

import { useAgentStore } from '../store';
import ImageGenerationForm from './ImageGenerationForm.vue';
import ImageStagingGallery from './ImageStagingGallery.vue';
import { useImageGenerationStore } from './store';

const props = defineProps<{
  workId: string;
  visible: boolean;
}>();

const agent = useAgentStore();
const settings = useSettingsStore();
const images = useImageGenerationStore();

async function ensureReady(workId: string) {
  if (!hasDesktopApi()) return;
  await agent.connect();
  if (!agent.connected) return;
  await Promise.all([images.loadSettings(), images.loadStaged(workId).catch(() => undefined)]);
}

watch(
  [() => props.visible, () => props.workId],
  ([visible, workId]) => {
    if (visible && workId) void ensureReady(workId);
  },
  { immediate: true }
);
</script>

<template>
  <aside class="image-gen-panel" aria-label="图像生成">
    <header class="image-gen-panel-header">
      <span class="image-gen-panel-title">图像生成</span>
      <AppTooltip text="图像生成设置">
        <AppButton
          type="button"
          icon
          size="xs"
          variant="ghost"
          aria-label="图像生成设置"
          @click="settings.openPanel('images')"
        >
          <span class="i-mingcute-settings-3-line size-4" aria-hidden="true" />
        </AppButton>
      </AppTooltip>
    </header>

    <div class="image-gen-panel-scroll">
      <ImageGenerationForm :work-id="props.workId" />
      <ImageStagingGallery :work-id="props.workId" />
    </div>
  </aside>
</template>

<style scoped lang="scss">
.image-gen-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--sidebar);
}

.image-gen-panel-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--border-subtle);
}

.image-gen-panel-title {
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 500;
}

.image-gen-panel-scroll {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow-y: auto;
}
</style>

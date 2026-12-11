<script setup lang="ts">
import { computed } from 'vue';

import type { WordCountMode } from '@chaptale/creation/text';

import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { SettingsSectionView as SettingsSection, SettingsToggleField, useSettingsStore } from '@/features/settings';

import { useEditorStore } from '../store';
import { WORD_COUNT_MODE_OPTIONS } from '../word-count';

const settings = useSettingsStore();
const editor = useEditorStore();
const autoSave = computed(() => settings.state?.settings.editor?.autoSave ?? false);
const currentMode = computed(
  () => WORD_COUNT_MODE_OPTIONS.find(option => option.value === editor.wordCountMode) ?? WORD_COUNT_MODE_OPTIONS[0]!
);
</script>
<template>
  <SettingsSection
    title="写作"
    title-id="settings-writing-title"
    description="正文与资料保存在本机作品库。每次正式保存记录修订，未保存输入另存恢复草稿。"
  >
    <div class="writing-settings">
      <SettingsToggleField
        :model-value="autoSave"
        title="自动保存"
        description="停止输入后保存正文；关闭时使用 Ctrl+S 手动保存。"
        :disabled="settings.isLoading"
        @update:model-value="editor.setAutoSave"
      />
      <div class="writing-field-row">
        <div class="writing-field-copy">
          <strong id="writing-word-count-mode-title">字数统计口径</strong>
          <span>{{ currentMode.description }}。Markdown 文稿自动忽略排版标记。</span>
        </div>
        <AppSelect
          class="writing-word-count-select"
          content-size="sm"
          :model-value="editor.wordCountMode"
          :disabled="settings.isLoading"
          aria-labelledby="writing-word-count-mode-title"
          @update:model-value="editor.setWordCountMode($event as WordCountMode)"
        >
          <AppSelectItem v-for="option in WORD_COUNT_MODE_OPTIONS" :key="option.value" :value="option.value">
            {{ option.label }}
          </AppSelectItem>
        </AppSelect>
      </div>
    </div>
  </SettingsSection>
</template>

<style scoped lang="scss">
.writing-settings {
  @apply flex min-w-0 flex-col gap-3;
}

.writing-field-row {
  @apply flex min-w-0 flex-wrap items-center gap-3 border-t pt-3;

  border-color: var(--border-subtle);
}

.writing-field-copy {
  @apply flex flex-1 flex-col gap-1;

  min-width: 12rem;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.5;

  strong {
    color: var(--foreground);
    font-size: var(--ui-font-size);
    font-weight: 600;
  }
}

.writing-field-row :deep(.writing-word-count-select) {
  flex: none;
  width: 10.5rem;
}
</style>

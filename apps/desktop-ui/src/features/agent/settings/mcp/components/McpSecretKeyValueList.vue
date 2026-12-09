<script setup lang="ts">
import { AppButton } from '@/components/AppButton';
import { AppInput } from '@/components/AppInput';
import { AppTooltip } from '@/components/AppTooltip';

import type { McpKvRow } from '../model/form-draft';

defineProps<{
  rows: McpKvRow[];
  title: string;
  hint: string;
  addLabel: string;
  /** 单个条目的中文名，如“环境变量”或“请求头”，用于无障碍标签与删除提示。 */
  itemLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
}>();

const emit = defineEmits<{
  add: [];
  remove: [id: number];
}>();
</script>

<template>
  <div class="mcp-kv-field">
    <div class="mcp-kv-header">
      <span class="mcp-kv-label">{{ title }}</span>
      <AppButton type="button" size="sm" variant="ghost" @click="emit('add')">
        <span class="i-mingcute-add-line size-4" aria-hidden="true" />
        <span>{{ addLabel }}</span>
      </AppButton>
    </div>
    <p class="mcp-kv-hint">{{ hint }}</p>
    <div v-if="rows.length" class="mcp-kv-rows">
      <div v-for="(row, index) in rows" :key="row.id" class="mcp-kv-row">
        <AppInput
          v-model="row.key"
          autocomplete="off"
          :placeholder="keyPlaceholder"
          :aria-label="`${itemLabel}名称 ${index + 1}`"
        />
        <AppInput
          v-model="row.value"
          :type="row.revealed ? 'text' : 'password'"
          autocomplete="new-password"
          :placeholder="valuePlaceholder"
          :aria-label="`${itemLabel}值 ${index + 1}`"
        >
          <template #suffix>
            <AppTooltip :text="row.revealed ? '隐藏值' : '显示值'">
              <button
                type="button"
                class="mcp-kv-toggle"
                :aria-label="row.revealed ? `隐藏${itemLabel}值 ${index + 1}` : `显示${itemLabel}值 ${index + 1}`"
                :aria-pressed="row.revealed"
                @click="row.revealed = !row.revealed"
              >
                <span
                  :class="row.revealed ? 'i-mingcute-eye-close-line' : 'i-mingcute-eye-2-line'"
                  class="size-4"
                  aria-hidden="true"
                />
              </button>
            </AppTooltip>
          </template>
        </AppInput>
        <AppTooltip :text="`删除${itemLabel}`">
          <AppButton
            type="button"
            icon
            size="sm"
            variant="ghost"
            :aria-label="`删除${itemLabel} ${index + 1}`"
            @click="emit('remove', row.id)"
          >
            <span class="i-mingcute-delete-2-line size-4" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.mcp-kv-field {
  @apply flex flex-col gap-2;
}

.mcp-kv-header {
  @apply flex items-center justify-between gap-2;
}

.mcp-kv-label {
  @apply font-medium;
  color: var(--foreground);
  font-size: var(--ui-font-size);
}

.mcp-kv-hint {
  @apply m-0 text-xs leading-5;
  color: var(--muted-foreground);
}

.mcp-kv-rows {
  @apply flex flex-col gap-2;
}

.mcp-kv-row {
  @apply grid grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)_auto] items-center gap-1.5;
}

.mcp-kv-toggle {
  @apply flex-center size-6 border-0 bg-transparent p-0 outline-none transition-colors duration-150;
  border-radius: var(--radius-control-sm);
  color: var(--muted-foreground);
  cursor: pointer;
}

.mcp-kv-toggle:hover {
  background: var(--surface-hover);
  color: var(--foreground);
}

.mcp-kv-toggle:focus-visible {
  box-shadow: var(--input-focus-shadow);
}
</style>

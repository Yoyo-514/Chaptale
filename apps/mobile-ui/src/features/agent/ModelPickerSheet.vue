<script setup lang="ts">
import { computed } from 'vue';

import type { ModelChoice } from '@chaptale/agent-host/protocol';

import { BottomSheet } from '@/shared';

import { modelKey, useAgentStore } from './store.ts';

defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  openSettings: [];
}>();

const agent = useAgentStore();

const groups = computed(() => {
  const map = new Map<string, ModelChoice[]>();
  for (const item of agent.models) {
    const list = map.get(item.provider);
    if (list) list.push(item);
    else map.set(item.provider, [item]);
  }
  return [...map.entries()];
});

async function handleSelect(model: ModelChoice) {
  emit('update:open', false);
  await agent.chooseModel(model);
}

function handleGoSettings() {
  emit('update:open', false);
  emit('openSettings');
}
</script>

<template>
  <BottomSheet :open="open" title="选择模型" tall @update:open="emit('update:open', $event)">
    <div v-if="groups.length === 0" class="empty-wrap">
      <p class="empty-msg">还没有可用的模型，请先添加模型供应商。</p>
      <button type="button" class="m-primary-btn" @click="handleGoSettings">前往配置模型</button>
    </div>

    <div v-else class="model-groups">
      <section v-for="[provider, list] in groups" :key="provider" class="group-section">
        <div class="group-label">{{ provider }}</div>
        <button
          v-for="item in list"
          :key="modelKey(item)"
          type="button"
          class="model-row"
          :class="{ 'is-active': modelKey(item) === agent.selectedModelKey }"
          @click="handleSelect(item)"
        >
          <div class="model-info">
            <div class="model-name">{{ item.name }}</div>
            <div v-if="item.name !== item.id" class="model-id">{{ item.id }}</div>
          </div>
          <span
            v-if="modelKey(item) === agent.selectedModelKey"
            class="i-mingcute-check-line size-5 check-icon"
            aria-hidden="true"
          />
        </button>
      </section>
    </div>
  </BottomSheet>
</template>

<style lang="scss" scoped>
.empty-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 20px 12px;
  text-align: center;
}

.empty-msg {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 14px;
}

.model-groups {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 14px;
}

.group-section {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 4px;
}

.group-label {
  padding: 0 8px;
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 600;
}

.model-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  width: 100%;
  padding: 8px 12px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  text-align: left;
  cursor: pointer;

  &.is-active {
    background: var(--secondary);
    color: var(--secondary-foreground);
  }

  &:active {
    background: var(--surface-hover);
  }
}

.model-info {
  min-width: 0;
  flex: 1;
}

.model-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 500;
}

.model-id {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted-foreground);
  font-size: 12px;
}

.check-icon {
  flex-shrink: 0;
  color: var(--primary-solid);
}
</style>

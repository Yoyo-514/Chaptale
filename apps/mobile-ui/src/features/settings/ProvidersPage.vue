<script setup lang="ts">
import type { ProviderView } from '@chaptale/agent-host/protocol';

defineProps<{
  providers: ProviderView[];
}>();

const emit = defineEmits<{
  add: [];
  edit: [provider: ProviderView];
}>();
</script>

<template>
  <div class="settings-scroll">
    <div v-if="providers.length === 0" class="m-empty">
      <span class="i-mingcute-ai-line size-10 empty-icon" aria-hidden="true" />
      <h2 class="m-empty-title">还没有模型供应商</h2>
      <p class="m-empty-desc">添加一个 OpenAI、Anthropic 或兼容接口的供应商即可开始对话。</p>
      <button type="button" class="m-primary-btn" @click="emit('add')">添加供应商</button>
    </div>

    <div v-else class="m-card group-card">
      <button v-for="item in providers" :key="item.id" type="button" class="provider-row" @click="emit('edit', item)">
        <div class="provider-meta">
          <div class="provider-name">{{ item.id }}</div>
          <div class="provider-sub">
            {{ item.config.models?.length ?? 0 }} 个模型 · {{ item.config.api || 'openai-completions' }}
            <template v-if="item.hasApiKey"> · 已配置密钥</template>
          </div>
        </div>
        <span class="i-mingcute-right-line size-4 row-arrow" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.settings-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  padding: 14px 14px max(24px, env(safe-area-inset-bottom));
}

.empty-icon {
  color: var(--muted-foreground);
  opacity: 0.7;
}

.group-card {
  padding: 2px 0;
}

.provider-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  text-align: left;
  cursor: pointer;

  &:last-child {
    border-bottom: 0;
  }

  &:active {
    background: var(--surface-hover);
  }
}

.provider-meta {
  min-width: 0;
  flex: 1;
}

.provider-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 500;
}

.provider-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted-foreground);
  font-size: 12px;
}

.row-arrow {
  flex-shrink: 0;
  color: var(--muted-foreground);
}
</style>

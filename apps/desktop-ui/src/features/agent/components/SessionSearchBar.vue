<script setup lang="ts">
import { computed } from 'vue';

import { AppButton } from '@/components/AppButton';
import { AppTooltip } from '@/components/AppTooltip';

/** position 是当前命中在 total 处里的序号，从 0 开始；定位的消息已不在显示的分支上时为 -1。 */
const props = defineProps<{ query: string; position: number; total: number }>();
const emit = defineEmits<{ step: [delta: 1 | -1]; back: []; close: [] }>();
const count = computed(() => {
  if (!props.total) return '没有命中';
  return props.position === -1 ? `共 ${props.total} 处` : `第 ${props.position + 1}/${props.total} 处`;
});
</script>

<template>
  <div class="session-search-bar" role="search" aria-label="会话内搜索">
    <span class="i-mingcute-search-line size-3.5 shrink-0" aria-hidden="true" />
    <span class="session-search-query">{{ query }}</span>
    <span class="session-search-count" role="status">{{ count }}</span>
    <AppTooltip text="上一处">
      <AppButton icon size="xs" variant="ghost" aria-label="上一处" :disabled="!total" @click="emit('step', -1)">
        <span class="i-mingcute-arrow-up-line size-3.5" aria-hidden="true" />
      </AppButton>
    </AppTooltip>
    <AppTooltip text="下一处">
      <AppButton icon size="xs" variant="ghost" aria-label="下一处" :disabled="!total" @click="emit('step', 1)">
        <span class="i-mingcute-arrow-down-line size-3.5" aria-hidden="true" />
      </AppButton>
    </AppTooltip>
    <AppButton size="xs" variant="ghost" @click="emit('back')">返回结果</AppButton>
    <AppTooltip text="关闭搜索">
      <AppButton icon size="xs" variant="ghost" aria-label="关闭搜索" @click="emit('close')">
        <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
      </AppButton>
    </AppTooltip>
  </div>
</template>

<style lang="scss">
.session-search-bar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
  padding: 3px 6px 3px 12px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.session-search-query {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  margin-left: 4px;
  color: var(--foreground);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-search-count {
  flex-shrink: 0;
  margin-right: 4px;
  font-variant-numeric: tabular-nums;
}
</style>

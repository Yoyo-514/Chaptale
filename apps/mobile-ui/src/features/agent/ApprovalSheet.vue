<script setup lang="ts">
import { computed } from 'vue';

import { BottomSheet } from '@/shared';

import { useAgentStore } from './store.ts';

const agent = useAgentStore();

const approval = computed(() => agent.activeApproval);
const pendingCount = computed(() => agent.snapshot.approvals.length);

const inputSummary = computed(() => {
  const input = approval.value?.input;
  if (input === undefined || input === null) return '';
  const text = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
});

const canRememberSession = computed(() => Boolean(approval.value?.remember));
</script>

<template>
  <BottomSheet
    :open="Boolean(approval)"
    :title="pendingCount > 1 ? `工具授权（剩余 ${pendingCount} 项）` : '工具授权'"
    :dismissible="false"
  >
    <div v-if="approval" class="approval-content">
      <div class="approval-tool">{{ approval.toolName }}</div>
      <pre v-if="inputSummary" class="approval-input">{{ inputSummary }}</pre>
      <p v-if="agent.approvalError?.id === approval.id" class="m-notice" role="alert">
        {{ agent.approvalError.message }}
      </p>
      <div class="approval-actions">
        <button type="button" class="m-danger-btn" @click="agent.approve(false)">拒绝</button>
        <button type="button" class="m-primary-btn" @click="agent.approve(true, 'once')">允许一次</button>
      </div>
      <button
        v-if="canRememberSession"
        type="button"
        class="m-secondary-btn session-btn"
        @click="agent.approve(true, 'session')"
      >
        本会话同类操作自动允许
      </button>
    </div>
  </BottomSheet>
</template>

<style lang="scss" scoped>
.approval-content {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 12px;
}

.approval-tool {
  font-size: 15px;
  font-weight: 600;
  word-break: break-all;
}

.approval-input {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface-muted);
  color: var(--foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}

.approval-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.session-btn {
  width: 100%;
}
</style>

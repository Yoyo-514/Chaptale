<script setup lang="ts">
import { ref, watch } from 'vue';

import type { HistoryItem } from '@chaptale/agent-host/protocol';

import { ConfirmSheet, SideDrawer } from '@/shared';

import { useAgentStore } from './store.ts';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  openWorkSwitcher: [];
  openSettings: [];
}>();

const agent = useAgentStore();
watch(
  () => props.open,
  open => {
    if (open) void agent.loadSessionCleanup();
  },
  { immediate: true }
);

const deleteConfirmOpen = ref(false);
const pendingDelete = ref<HistoryItem | null>(null);

function formatModified(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function handleNewSession() {
  agent.startNewSession();
  emit('update:open', false);
}

async function handleSelectHistory(item: HistoryItem) {
  emit('update:open', false);
  await agent.openHistory(item);
}

function requestDelete(item: HistoryItem) {
  pendingDelete.value = item;
  deleteConfirmOpen.value = true;
}

async function confirmDelete() {
  const target = pendingDelete.value;
  pendingDelete.value = null;
  if (!target) return;
  await agent.deleteHistory(target);
}

function handleOpenWorkSwitcher() {
  emit('update:open', false);
  emit('openWorkSwitcher');
}

function handleOpenSettings() {
  emit('update:open', false);
  emit('openSettings');
}
</script>

<template>
  <SideDrawer :open="open" label="历史对话" @update:open="emit('update:open', $event)">
    <template #header>
      <div class="drawer-head-row">
        <button type="button" class="scope-btn" @click="handleOpenWorkSwitcher">
          <span
            :class="agent.chatWorkId === null ? 'i-mingcute-chat-3-line' : 'i-mingcute-book-2-line'"
            class="size-5 scope-icon"
            aria-hidden="true"
          />
          <span class="scope-title">{{ agent.chatWorkTitle }}</span>
          <span class="i-mingcute-down-line size-4 scope-icon" aria-hidden="true" />
        </button>
        <button type="button" class="m-icon-btn" aria-label="关闭历史" @click="emit('update:open', false)">
          <span class="i-mingcute-close-line size-5" aria-hidden="true" />
        </button>
      </div>

      <button type="button" class="new-chat-btn" @click="handleNewSession">
        <span class="i-mingcute-add-line size-5" aria-hidden="true" />
        <span>新建对话</span>
      </button>
    </template>

    <div v-if="agent.historyError" role="alert" class="history-notice">{{ agent.historyError }}</div>
    <div v-if="agent.sessionCleanup.length" class="history-notice">
      <div role="alert">
        对话已删除，以下目录还没清理：
        <div v-for="item in agent.sessionCleanup" :key="item.path">
          {{ item.path }}<template v-if="item.message">（{{ item.message }}）</template>
        </div>
      </div>
      <button type="button" class="new-chat-btn" :disabled="agent.cleaningSessions" @click="agent.retrySessionCleanup">
        {{ agent.cleaningSessions ? '正在清理…' : '重试清理' }}
      </button>
    </div>
    <div v-if="agent.filteredHistory.length === 0" class="drawer-empty">当前范围还没有历史对话</div>
    <div v-else class="history-list">
      <div
        v-for="item in agent.filteredHistory"
        :key="item.file"
        class="history-row"
        :class="{ 'is-active': agent.activeSession?.file === item.file }"
      >
        <button type="button" class="history-main" @click="handleSelectHistory(item)">
          <div class="history-title">{{ item.title || '未命名对话' }}</div>
          <div class="history-time">{{ formatModified(item.modified) }}</div>
        </button>
        <button
          type="button"
          class="m-icon-btn delete-btn"
          :aria-label="`删除会话 ${item.title || '未命名对话'}`"
          @click="requestDelete(item)"
        >
          <span class="i-mingcute-delete-2-line size-4" aria-hidden="true" />
        </button>
      </div>
    </div>

    <template #footer>
      <button type="button" class="drawer-footer-btn" @click="handleOpenSettings">
        <span class="i-mingcute-settings-3-line size-5" aria-hidden="true" />
        <span>设置</span>
      </button>
    </template>
  </SideDrawer>

  <ConfirmSheet
    v-model:open="deleteConfirmOpen"
    title="删除这条对话？"
    :message="`删除后无法恢复：${pendingDelete?.title || '未命名对话'}`"
    confirm-label="删除"
    danger
    @confirm="confirmDelete"
  />
</template>

<style lang="scss" scoped>
.drawer-head-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.scope-btn {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 0 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  text-align: left;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}

.scope-icon {
  flex-shrink: 0;
  color: var(--muted-foreground);
}

.scope-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 600;
}

.new-chat-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 44px;
  margin-top: 6px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-elevated);
  color: var(--foreground);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}

.history-notice {
  padding: 8px 16px;
  font-size: 13px;
  overflow-wrap: anywhere;
  user-select: text;
}

.drawer-empty {
  padding: 28px 16px;
  color: var(--muted-foreground);
  font-size: 13px;
  text-align: center;
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
}

.history-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  border-radius: 10px;

  &.is-active {
    background: var(--secondary);
    color: var(--secondary-foreground);
  }
}

.history-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  padding: 10px 8px 10px 12px;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.history-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 500;
}

.history-time {
  color: var(--muted-foreground);
  font-size: 11px;
  font-variant-numeric: tabular-nums;

  .is-active & {
    color: var(--secondary-foreground);
    opacity: 0.8;
  }
}

.delete-btn {
  min-width: 44px;
  min-height: 44px;
  color: var(--muted-foreground);
}

.drawer-footer-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  width: 100%;
  padding: 0 12px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--foreground);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}
</style>

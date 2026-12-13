<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import type { EditMode } from '@chaptale/agent-host/protocol';

import { WorkSwitcherSheet } from '@/features/works';
import { useWriterStore } from '@/features/writer';
import { ConfirmSheet } from '@/shared';

import HistoryDrawer from './HistoryDrawer.vue';
import MessageItem from './MessageItem.vue';
import ModelPickerSheet from './ModelPickerSheet.vue';
import { useAgentStore } from './store.ts';

defineProps<{
  canReturnWriter: boolean;
}>();

const emit = defineEmits<{
  close: [];
  openSettings: [page: 'home' | 'providers'];
}>();

const agent = useAgentStore();
const writer = useWriterStore();

const historyOpen = ref(false);
const modelPickerOpen = ref(false);
const workSwitcherOpen = ref(false);
const rejectConfirmOpen = ref(false);
const draftText = ref('');
const messagesEl = ref<HTMLElement | null>(null);
const stickToBottom = ref(true);

const MODE_LABELS: Record<EditMode, string> = {
  review: '审阅修改',
  discuss: '仅讨论',
  direct: '直接修改'
};

const visibleMessages = computed(() =>
  (agent.activeSession?.messages ?? []).filter(item => item.role !== 'toolResult')
);

const isRunning = computed(() => Boolean(agent.activeSession?.running));
const canSend = computed(() => Boolean(draftText.value.trim()) && !agent.isReadonly);

const composerPlaceholder = computed(() => {
  if (agent.isReadonly) return '只读历史会话，不可继续发送';
  if (isRunning.value) return '输入内容将在本轮完成后排队发送…';
  return '输入消息…';
});

function handleScroll() {
  const el = messagesEl.value;
  if (!el) return;
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
}

async function scrollToBottom() {
  await nextTick();
  const el = messagesEl.value;
  if (el && stickToBottom.value) {
    el.scrollTop = el.scrollHeight;
  }
}

watch(
  () => {
    const msgs = visibleMessages.value;
    const last = msgs[msgs.length - 1];
    return `${agent.activeId ?? ''}:${msgs.length}:${last?.text.length ?? 0}:${last?.thinking.length ?? 0}`;
  },
  () => {
    void scrollToBottom();
  }
);

async function handleSend() {
  if (!canSend.value) return;
  const text = draftText.value;
  draftText.value = '';
  stickToBottom.value = true;
  const ok = await agent.send(text);
  if (!ok) draftText.value = text;
}

async function handleAcceptAll() {
  await agent.decideAllPending('accept');
}

async function handleRejectAll() {
  await agent.decideAllPending('reject');
}
</script>

<template>
  <div class="chat-page">
    <header class="m-topbar">
      <button v-if="canReturnWriter" type="button" class="m-icon-btn" aria-label="返回写作" @click="emit('close')">
        <span class="i-mingcute-left-line size-5" aria-hidden="true" />
      </button>
      <button type="button" class="m-icon-btn" aria-label="历史对话" @click="historyOpen = true">
        <span class="i-mingcute-history-line size-5" aria-hidden="true" />
      </button>

      <button type="button" class="model-trigger" :disabled="agent.isReadonly" @click="modelPickerOpen = true">
        <span class="model-trigger-name">{{ agent.selectedModel?.name ?? '选择模型' }}</span>
        <span v-if="!agent.isReadonly" class="i-mingcute-down-line size-4" aria-hidden="true" />
      </button>

      <button type="button" class="m-icon-btn" aria-label="新建对话" @click="agent.startNewSession()">
        <span class="i-mingcute-add-line size-5" aria-hidden="true" />
      </button>
    </header>

    <div v-if="agent.activeSession?.readonly" class="m-notice is-warn">
      <span class="notice-text">只读历史：{{ agent.activeSession.readonly.message }}</span>
    </div>

    <div v-if="agent.activeSession?.retrying" class="m-notice is-info">
      <span class="notice-text">
        正在重试（{{ agent.activeSession.retrying.attempt }}/{{ agent.activeSession.retrying.maxAttempts }}）：{{
          agent.activeSession.retrying.errorMessage
        }}
      </span>
    </div>

    <div v-if="agent.activeSession?.error" class="m-notice">
      <span class="notice-text">{{ agent.activeSession.error }}</span>
      <button type="button" class="banner-btn" @click="agent.dismissSessionError()">关闭</button>
    </div>

    <div v-else-if="agent.notice" class="m-notice">
      <span class="notice-text">{{ agent.notice }}</span>
      <button type="button" class="banner-btn" @click="agent.notice = ''">关闭</button>
    </div>

    <main ref="messagesEl" class="messages-scroll" @scroll="handleScroll">
      <div v-if="visibleMessages.length === 0" class="m-empty">
        <span class="i-mingcute-chat-3-line size-10 empty-icon" aria-hidden="true" />
        <h2 class="m-empty-title">{{ agent.chatWorkTitle }}</h2>
        <p class="m-empty-desc">
          {{
            agent.models.length === 0
              ? '尚未配置模型供应商，请先前往设置完成配置。'
              : agent.chatWorkId === null
                ? '当前为独立会话，适合头脑风暴和自由讨论。'
                : '可以围绕当前作品讨论大纲、校对正文或让助手提出修订建议。'
          }}
        </p>
        <button
          v-if="agent.models.length === 0"
          type="button"
          class="m-primary-btn"
          @click="emit('openSettings', 'providers')"
        >
          配置模型供应商
        </button>
      </div>

      <div v-else class="messages-list">
        <MessageItem
          v-for="(msg, index) in visibleMessages"
          :key="msg.entryId ?? `${msg.role}-${index}`"
          :message="msg"
          :streaming="isRunning && index === visibleMessages.length - 1"
        />
      </div>
    </main>

    <div v-if="agent.reviewItems.length > 0" class="review-bar">
      <span class="review-bar-text">{{ agent.reviewItems.length }} 项待审修改</span>
      <button type="button" class="m-chip-btn" :disabled="agent.decidingReview" @click="rejectConfirmOpen = true">
        全部拒绝
      </button>
      <button type="button" class="m-chip-btn is-primary" :disabled="agent.decidingReview" @click="handleAcceptAll">
        {{ agent.decidingReview ? '处理中' : '全部接受' }}
      </button>
    </div>

    <footer class="composer-wrap">
      <div class="composer-meta">
        <button type="button" class="meta-chip" :disabled="agent.isReadonly" @click="agent.cycleMode()">
          {{ MODE_LABELS[agent.selectedMode] }}
        </button>
        <button type="button" class="meta-chip" @click="workSwitcherOpen = true">
          {{ agent.chatWorkTitle }}
        </button>
      </div>

      <div class="composer-box">
        <textarea
          v-model="draftText"
          rows="1"
          class="composer-input"
          :placeholder="composerPlaceholder"
          :disabled="agent.isReadonly"
        />
        <button
          v-if="isRunning && !draftText.trim()"
          type="button"
          class="send-btn is-stop"
          aria-label="停止生成"
          @click="agent.stop()"
        >
          <span class="i-mingcute-stop-fill size-4" aria-hidden="true" />
        </button>
        <button v-else type="button" class="send-btn" :disabled="!canSend" aria-label="发送消息" @click="handleSend">
          <span class="i-mingcute-arrow-up-line size-5" aria-hidden="true" />
        </button>
      </div>
    </footer>

    <HistoryDrawer
      v-model:open="historyOpen"
      @open-work-switcher="workSwitcherOpen = true"
      @open-settings="emit('openSettings', 'home')"
    />

    <ModelPickerSheet v-model:open="modelPickerOpen" @open-settings="emit('openSettings', 'providers')" />

    <WorkSwitcherSheet
      v-model:open="workSwitcherOpen"
      :selected-work-id="agent.chatWorkId"
      :allow-independent="true"
      @select="agent.selectChatWork"
      @create="run => writer.requestSwitch(run, '新建')"
    />

    <ConfirmSheet
      v-model:open="rejectConfirmOpen"
      title="拒绝全部待审修改？"
      :message="`将拒绝当前会话提出的 ${agent.reviewItems.length} 项待审修改，正式文稿保持不变。`"
      confirm-label="全部拒绝"
      danger
      @confirm="handleRejectAll"
    />
  </div>
</template>

<style lang="scss" scoped>
.chat-page {
  display: flex;
  height: 100%;
  width: 100%;
  min-height: 0;
  flex-direction: column;
  background: var(--background);
}

.model-trigger {
  display: inline-flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 40px;
  padding: 0 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }

  &:disabled {
    opacity: 0.65;
    cursor: default;
  }
}

.model-trigger-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.notice-text {
  min-width: 0;
  flex: 1;
}

.banner-btn {
  flex-shrink: 0;
  min-height: 30px;
  padding: 0 10px;
  border: 1px solid currentcolor;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.messages-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
}

.empty-icon {
  color: var(--primary-solid);
  opacity: 0.85;
}

.messages-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 16px 14px 20px;
}

.review-bar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border-subtle);
  background: var(--warning-background);
  color: var(--warning-foreground);
}

.review-bar-text {
  min-width: 0;
  flex: 1;
  font-size: 13px;
  font-weight: 500;
}

.composer-wrap {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px max(10px, env(safe-area-inset-bottom));
  border-top: 1px solid var(--border-subtle);
  background: var(--surface);
}

:global(:root[data-keyboard-open='true']) .composer-wrap {
  padding-bottom: 8px;
}

.composer-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.meta-chip {
  flex-shrink: 0;
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface-elevated);
  color: var(--muted-foreground);
  font-size: 12px;
  cursor: pointer;

  &:disabled {
    opacity: 0.55;
    cursor: default;
  }
}

.composer-box {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 6px 6px 6px 12px;
  border: 1px solid var(--border);
  border-radius: 18px;
  background: var(--surface-elevated);

  &:focus-within {
    border-color: var(--primary-solid);
  }
}

.composer-input {
  min-height: 34px;
  max-height: 120px;
  flex: 1;
  padding: 6px 0;
  border: 0;
  resize: none;
  background: transparent;
  color: var(--foreground);
  font-size: 15px;
  line-height: 1.45;
  outline: none;
}

.send-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border: 0;
  border-radius: 999px;
  background: var(--primary-solid);
  color: var(--primary-solid-foreground);
  cursor: pointer;

  &.is-stop {
    background: var(--destructive);
    color: var(--destructive-foreground);
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }
}
</style>

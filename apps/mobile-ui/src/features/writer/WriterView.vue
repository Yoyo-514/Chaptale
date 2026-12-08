<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';

import type { Entry } from '@chaptale/creation/contracts';

import { useWorksStore, WorkSwitcherSheet } from '@/features/works';
import { useKeyboard } from '@/platform';
import { ConfirmSheet } from '@/shared';

import DirectoryDrawer from './DirectoryDrawer.vue';
import { useWriterStore } from './store.ts';
import SymbolBar, { type QuickSymbol } from './SymbolBar.vue';

defineProps<{
  agentRunning: boolean;
  pendingReviewCount: number;
}>();

const emit = defineEmits<{
  openChat: [];
  openSettings: [];
}>();

const worksStore = useWorksStore();
const writer = useWriterStore();
const keyboard = useKeyboard();

const drawerOpen = ref(false);
const workSwitcherOpen = ref(false);
const editorFocused = ref(false);
const editorEl = ref<HTMLTextAreaElement | null>(null);

type PendingSwitch = { kind: 'entry'; entry: Entry } | { kind: 'work'; workId: string };
const unsavedConfirmOpen = ref(false);
const pendingSwitch = ref<PendingSwitch | null>(null);

const showSymbolBar = computed(() => keyboard.open.value && editorFocused.value && writer.activeDocument !== null);

const statusText = computed(() => {
  if (!writer.activeDocument) return '';
  if (writer.saving) return '保存中…';
  if (writer.dirty) return `${writer.wordCount} 字 · 未保存`;
  return `${writer.wordCount} 字 · 已保存`;
});

function handleTitleInput(event: Event) {
  writer.updateTitle((event.target as HTMLInputElement).value);
}

function handleContentInput(event: Event) {
  writer.updateContent((event.target as HTMLTextAreaElement).value);
}

function handleInsertSymbol(symbol: QuickSymbol) {
  const el = editorEl.value;
  if (!el) return;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const nextPos = start + symbol.cursorOffset;
  el.setRangeText(symbol.text, start, end, 'end');
  el.setSelectionRange(nextPos, nextPos);
  writer.updateContent(el.value);
  void nextTick(() => {
    el.focus();
    el.setSelectionRange(nextPos, nextPos);
  });
}

function requestEntrySwitch(entry: Entry) {
  if (writer.activeDocument?.id === entry.id) return;
  if (writer.dirty) {
    pendingSwitch.value = { kind: 'entry', entry };
    unsavedConfirmOpen.value = true;
    return;
  }
  void writer.openEntry(entry);
}

function requestWorkSwitch(workId: string | null) {
  if (!workId || workId === worksStore.activeWorkId) return;
  if (writer.dirty) {
    pendingSwitch.value = { kind: 'work', workId };
    unsavedConfirmOpen.value = true;
    return;
  }
  worksStore.selectWork(workId);
}

async function runPendingSwitch() {
  const action = pendingSwitch.value;
  pendingSwitch.value = null;
  if (!action) return;
  if (action.kind === 'entry') {
    await writer.openEntry(action.entry);
  } else {
    worksStore.selectWork(action.workId);
  }
}

async function handleSaveAndSwitch() {
  const ok = await writer.save();
  if (ok) {
    await runPendingSwitch();
  } else {
    pendingSwitch.value = null;
  }
}

async function handleDiscardAndSwitch() {
  await writer.discardUnsavedChanges();
  await runPendingSwitch();
}

async function handleQuickCreateChapter() {
  await writer.createDocument('第一章', 'manuscript');
}
</script>

<template>
  <div class="writer-page">
    <header class="m-topbar">
      <button type="button" class="m-icon-btn" aria-label="打开目录" @click="drawerOpen = true">
        <span class="i-mingcute-menu-line size-5" aria-hidden="true" />
      </button>

      <div class="topbar-center">
        <div class="topbar-title">
          {{ writer.activeDocument ? writer.title || '未命名' : (worksStore.activeWork?.title ?? 'Chaptale') }}
        </div>
        <div v-if="statusText" class="topbar-sub">{{ statusText }}</div>
      </div>

      <button
        v-if="writer.activeDocument && (writer.dirty || writer.saving)"
        type="button"
        class="m-chip-btn is-primary"
        :disabled="writer.saving"
        @click="writer.save()"
      >
        {{ writer.saving ? '保存中' : '保存' }}
      </button>

      <button type="button" class="m-icon-btn chat-trigger" aria-label="打开 AI 对话" @click="emit('openChat')">
        <span class="i-mingcute-sparkles-2-line size-5" aria-hidden="true" />
        <span v-if="pendingReviewCount > 0" class="chat-badge">{{ pendingReviewCount }}</span>
        <span v-else-if="agentRunning" class="chat-dot" aria-hidden="true" />
      </button>
    </header>

    <div v-if="writer.recoveryDraft" class="m-notice is-warn">
      <span class="notice-text">发现上次未保存的草稿</span>
      <button type="button" class="banner-btn" @click="writer.discardRecoveryDraft()">放弃</button>
      <button type="button" class="banner-btn is-strong" @click="writer.restoreRecoveryDraft()">恢复</button>
    </div>

    <div v-else-if="writer.conflictDocument" class="m-notice">
      <span class="notice-text">正文已被其他操作更新</span>
      <button type="button" class="banner-btn" @click="writer.resolveConflictAcceptLatest()">载入最新</button>
      <button type="button" class="banner-btn is-strong" @click="writer.resolveConflictKeepLocal()">覆盖保存</button>
    </div>

    <div v-else-if="writer.notice" class="m-notice">
      <span class="notice-text">{{ writer.notice }}</span>
      <button type="button" class="banner-btn" @click="writer.notice = ''">关闭</button>
    </div>

    <main class="writer-body">
      <div v-if="!worksStore.activeWork" class="m-empty">
        <span class="i-mingcute-book-2-line size-10 empty-icon" aria-hidden="true" />
        <h2 class="m-empty-title">开始第一部作品</h2>
        <p class="m-empty-desc">新建一部小说或剧本，或者先和 AI 聊聊灵感与大纲。</p>
        <div class="empty-actions">
          <button type="button" class="m-primary-btn" @click="workSwitcherOpen = true">新建作品</button>
          <button type="button" class="m-secondary-btn" @click="emit('openChat')">打开 AI 助手</button>
        </div>
      </div>

      <div v-else-if="!writer.activeDocument && !writer.loading" class="m-empty">
        <span class="i-mingcute-edit-2-line size-10 empty-icon" aria-hidden="true" />
        <h2 class="m-empty-title">{{ worksStore.activeWork.title }}</h2>
        <p class="m-empty-desc">这部作品还没有章节，新建第一章开始写作吧。</p>
        <div class="empty-actions">
          <button type="button" class="m-primary-btn" @click="handleQuickCreateChapter">新建第一章</button>
          <button type="button" class="m-secondary-btn" @click="drawerOpen = true">打开目录</button>
        </div>
      </div>

      <div v-else-if="writer.loading && !writer.activeDocument" class="m-empty">
        <p class="m-empty-desc">正在载入文稿…</p>
      </div>

      <div v-else class="editor-surface">
        <input
          :value="writer.title"
          type="text"
          class="doc-title-input"
          placeholder="章节标题"
          maxlength="120"
          @input="handleTitleInput"
        />
        <textarea
          ref="editorEl"
          :value="writer.content"
          class="doc-textarea"
          placeholder="开始写作…"
          @input="handleContentInput"
          @focus="editorFocused = true"
          @blur="editorFocused = false"
        />
      </div>
    </main>

    <SymbolBar v-if="showSymbolBar" @insert="handleInsertSymbol" />

    <DirectoryDrawer
      v-model:open="drawerOpen"
      @open-work-switcher="workSwitcherOpen = true"
      @open-settings="emit('openSettings')"
      @select-entry="requestEntrySwitch"
    />

    <WorkSwitcherSheet
      v-model:open="workSwitcherOpen"
      :selected-work-id="worksStore.activeWorkId"
      :allow-independent="false"
      @select="requestWorkSwitch"
    />

    <ConfirmSheet
      v-model:open="unsavedConfirmOpen"
      title="当前文稿有未保存修改"
      message="切换前是否保存当前更改？"
      confirm-label="保存并切换"
      secondary-label="放弃修改并切换"
      cancel-label="继续编辑"
      @confirm="handleSaveAndSwitch"
      @secondary="handleDiscardAndSwitch"
    />
  </div>
</template>

<style lang="scss" scoped>
.writer-page {
  display: flex;
  height: 100%;
  width: 100%;
  min-height: 0;
  flex-direction: column;
  background: var(--background);
}

.topbar-center {
  min-width: 0;
  flex: 1;
  padding: 0 4px;
}

.topbar-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
}

.topbar-sub {
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.chat-trigger {
  color: var(--primary-solid);
}

.chat-badge {
  position: absolute;
  top: 6px;
  right: 6px;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--destructive);
  color: var(--destructive-foreground);
  font-size: 11px;
  font-weight: 600;
  line-height: 17px;
  text-align: center;
}

.chat-dot {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--primary-solid);
}

.notice-text {
  min-width: 0;
  flex: 1;
}

.banner-btn {
  flex-shrink: 0;
  min-height: 32px;
  padding: 0 10px;
  border: 1px solid currentcolor;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;

  &.is-strong {
    border-color: transparent;
    background: var(--foreground);
    color: var(--surface-elevated);
  }
}

.writer-body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}

.empty-icon {
  color: var(--muted-foreground);
  opacity: 0.7;
}

.empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 8px;
}

.editor-surface {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--surface-elevated);
}

.doc-title-input {
  flex-shrink: 0;
  width: 100%;
  padding: 14px 18px 8px;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--foreground);
  font-size: 18px;
  font-weight: 600;
  outline: none;
}

.doc-textarea {
  min-height: 0;
  flex: 1;
  width: 100%;
  padding: 14px 18px max(24px, env(safe-area-inset-bottom));
  border: 0;
  resize: none;
  background: transparent;
  color: var(--foreground);
  font-size: var(--editor-font-size);
  line-height: 1.85;
  outline: none;
}

:global(:root[data-keyboard-open='true']) .doc-textarea {
  padding-bottom: 14px;
}
</style>

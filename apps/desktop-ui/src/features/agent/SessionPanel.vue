<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';

import type {
  ApprovalScope,
  ChatEntryReference,
  EditorContext,
  McpApprovalRememberTarget,
  MessageAttachmentInput
} from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppDropdownMenu, AppDropdownMenuItem } from '@/components/AppDropdownMenu';
import { AppInput } from '@/components/AppInput';
import { AppTooltip } from '@/components/AppTooltip';
import { useReviewStore } from '@/features/editor';
import { useSettingsStore } from '@/features/settings';
import { useWorkbenchStore } from '@/features/workbench';
import { getDesktopApi } from '@/utils/desktop-api';

import BranchPreview from './components/BranchPreview.vue';
import MessageComposer from './components/MessageComposer.vue';
import MessageList from './components/MessageList.vue';
import PendingReviewCard from './components/PendingReviewCard.vue';
import SessionHistory from './components/SessionHistory.vue';
import SessionSearchBar from './components/SessionSearchBar.vue';
import SessionSettings from './components/SessionSettings.vue';
import { formatAgentError } from './error-format';
import { messageHits, useHistorySearchStore } from './history-search';
import { type SessionEntry, useAgentStore } from './store';
import { createTranscriptMemory, type TranscriptMemory } from './transcript-viewport';

const props = defineProps<{ visible: boolean }>();
const agent = useAgentStore();
const navigation = useWorkbenchStore();
const settings = useSettingsStore();
const review = useReviewStore();
const search = useHistorySearchStore();
const body = ref<HTMLElement>();
const transcripts = new Map<string, TranscriptMemory>();

function transcriptMemory(id: string) {
  let memory = transcripts.get(id);
  if (!memory) transcripts.set(id, (memory = createTranscriptMemory()));
  return memory;
}
const approvals = computed(() => agent.state?.approvals.filter(item => item.sessionId === agent.activeId) ?? []);
const banner = computed(() => {
  const text = agent.error || agent.active?.error;
  if (!text) return undefined;
  const level = agent.error ? 'error' : (agent.active?.noticeLevel ?? 'error');
  return { text, level, formatted: formatAgentError(text) };
});
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => (banner.value?.level === 'info' ? banner.value.text : ''),
  infoText => {
    clearTimeout(bannerTimer);
    if (!infoText) return;
    bannerTimer = setTimeout(() => {
      void agent.dismissError();
    }, 4000);
  },
  { immediate: true }
);
watch(
  () => navigation.agentView,
  () => {
    agent.error = '';
  }
);
onBeforeUnmount(() => clearTimeout(bannerTimer));
function openModelSettings() {
  void agent.dismissError();
  settings.openPanel('llm');
}
const title = computed(() => (agent.active ? agent.title(agent.active) : '新会话'));
/** 标题下拉列出当前范围最近的会话，完整列表在「全部历史」子页。 */
const renaming = ref(false);
const nameDraft = ref('');
const nameInput = ref<{ $el: HTMLElement }>();
const renamable = computed(() => agent.connected && Boolean(agent.active) && !agent.active?.readonly);
/** 重命名从更多菜单进入，子页里先回到会话视图；菜单关闭时由标题输入框接管焦点，取代默认的触发器焦点恢复。 */
function startRename() {
  nameDraft.value = title.value;
  renaming.value = true;
  navigation.agentView = 'chat';
}
function focusRename(event: Event) {
  if (!renaming.value) return;
  event.preventDefault();
  nameInput.value?.$el.querySelector('input')?.select();
}
async function finishRename(save: boolean) {
  if (!renaming.value) return;
  renaming.value = false;
  const name = nameDraft.value.trim();
  if (save && name && name !== title.value) await agent.rename(agent.activeId!, name);
}
watch(
  () => navigation.auxiliaryOpen,
  visible => {
    if (visible) void agent.connect();
  },
  { immediate: true }
);
// 作者正在查看的会话：交付摘要随之刷新，新写入的待审修改可切到前台。
watch(
  () => (navigation.auxiliaryOpen && navigation.agentView === 'chat' ? (agent.active?.sessionId ?? null) : null),
  id => {
    review.viewingSessionId = id;
  },
  { immediate: true }
);
function create() {
  agent.newDraft();
  navigation.agentView = 'chat';
}
function createIndependent() {
  void agent.newDraft(true);
  navigation.agentView = 'chat';
}
function select(entry: SessionEntry) {
  void agent.view(entry);
  navigation.agentView = 'chat';
}
function approve(id: string, allow: boolean, scope?: ApprovalScope, mcpTarget?: McpApprovalRememberTarget) {
  void agent.perform(() =>
    getDesktopApi().agentHost.request('approve', {
      id,
      allow,
      ...(scope && { scope }),
      ...(mcpTarget && { mcpTarget })
    })
  );
}

type PendingBranchAction =
  | {
      kind: 'edit';
      entryId: string;
      text: string;
      editorContext?: EditorContext;
      references?: ChatEntryReference[];
      attachments?: MessageAttachmentInput[];
    }
  | { kind: 'switch'; leafId: string; locate?: string };
const branchConfirmOpen = ref(false);
const pendingBranchAction = shallowRef<PendingBranchAction>();
const pendingReviewCount = computed(() => {
  const sessionId = agent.active?.sessionId;
  if (!sessionId) return 0;
  return (review.summaries[sessionId] ?? []).reduce((sum, item) => sum + item.count, 0);
});
function requestEditMessage(payload: {
  entryId: string;
  text: string;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: MessageAttachmentInput[];
}) {
  if (pendingReviewCount.value > 0) {
    pendingBranchAction.value = { kind: 'edit', ...payload };
    branchConfirmOpen.value = true;
    return;
  }
  void agent.editMessage(payload.entryId, payload.text, payload.editorContext, false, {
    references: payload.references,
    attachments: payload.attachments
  });
}
/** locate 是切完后要定位的消息，从另一分支的只读子页切过来时使用。 */
function requestSwitchBranch(leafId: string, locate?: string) {
  if (pendingReviewCount.value > 0) {
    pendingBranchAction.value = { kind: 'switch', leafId, locate };
    branchConfirmOpen.value = true;
    return;
  }
  void switchBranch(leafId, false, locate);
}
async function switchBranch(leafId: string, discardPending: boolean, locate?: string) {
  const id = agent.activeId!;
  if (!(await agent.switchBranch(leafId, discardPending))) return;
  if (locate !== undefined && agent.activeId === id) {
    search.locate(id, locate);
    navigation.agentView = 'chat';
  }
  if (search.terms.length) void search.run();
}
function confirmBranchAction() {
  const action = pendingBranchAction.value!;
  if (action.kind === 'edit') {
    void agent.editMessage(action.entryId, action.text, action.editorContext, true, {
      references: action.references,
      attachments: action.attachments
    });
  } else void switchBranch(action.leafId, true, action.locate);
}

/**
 * 从搜索结果点开、定位在当前会话里的命中，会话顶部显示搜索栏：
 * 命中在会话显示的分支上时直接定位，在另一分支上时进只读子页。
 */
const located = computed(() => {
  const location = search.located;
  if (!location || location.id !== agent.active?.id || !search.terms.length) return undefined;
  return Boolean(location.branch) === (navigation.agentView === 'branch') ? location : undefined;
});
/** 命中在另一分支时的只读子页。 */
const branch = computed(() => located.value?.branch);
/** 显示的分支里命中的消息，按显示顺序。 */
const hits = computed(() =>
  located.value ? messageHits(branch.value?.messages ?? agent.active!.messages, search.terms) : []
);
const position = computed(() => (located.value ? hits.value.indexOf(located.value.entryId) : -1));
const transcriptSearch = computed(
  () => located.value && { terms: search.terms, hits: hits.value, target: located.value }
);
/** 上一条、下一条首尾相接；定位的消息已不在显示的分支上时，从头或从尾开始。 */
function step(delta: 1 | -1) {
  const list = hits.value;
  const from = position.value === -1 ? (delta === 1 ? -1 : 0) : position.value;
  search.locate(agent.activeId!, list[(from + delta + list.length) % list.length]!, branch.value);
}
/** 关闭搜索栏；另一分支的子页随之关闭，回到会话。 */
function closeSearch() {
  search.close();
  navigation.agentView = 'chat';
}
/** 另一分支与会话显示的分支分叉后的第一条作者消息；提示条写明它的版本，逐条查看时不变。 */
const branchMessage = computed(() => {
  const shown = new Set(agent.active!.messages.map(message => message.entryId));
  return branch.value!.messages.find(message => message.role === 'user' && !shown.has(message.entryId));
});
function switchToBranch() {
  requestSwitchBranch(branch.value!.leafId, located.value!.entryId);
}
// 切换会话后搜索高亮消失；正在查看的另一分支属于原来的会话，回到会话视图。
watch(
  () => agent.activeId,
  id => {
    if (!search.located || search.located.id === id) return;
    search.close();
    if (navigation.agentView === 'branch') navigation.agentView = 'chat';
  }
);
const subtitles = { history: '全部历史', settings: '会话设置' } as const;
</script>

<template>
  <section class="agent-panel" aria-label="会话视图">
    <header class="agent-header">
      <h2 v-if="navigation.agentView === 'branch'" class="agent-header-subtitle" :title="title">{{ title }}</h2>
      <template v-else-if="navigation.agentView !== 'chat'">
        <AppButton
          size="xs"
          variant="ghost"
          class="agent-back"
          aria-label="返回会话"
          @click="navigation.agentView = 'chat'"
        >
          <span class="i-mingcute-left-line size-4" aria-hidden="true" />
        </AppButton>
        <h2 class="agent-header-subtitle">{{ subtitles[navigation.agentView] }}</h2>
      </template>
      <template v-else>
        <AppInput
          v-if="renaming"
          ref="nameInput"
          v-model="nameDraft"
          class="agent-title-input"
          aria-label="会话名称"
          maxlength="80"
          @keydown.enter.prevent="finishRename(true)"
          @keydown.esc.prevent="finishRename(false)"
          @blur="finishRename(true)"
        />
        <AppDropdownMenu v-else align="start" content-size="md" :disabled="!agent.connected">
          <template #trigger>
            <button type="button" class="agent-title-button" aria-label="切换会话" :disabled="!agent.connected">
              <span class="agent-title-text">{{ title }}</span>
              <span class="i-mingcute-down-line size-3.5 shrink-0" aria-hidden="true" />
            </button>
          </template>
          <p v-if="agent.recent.length" class="agent-menu-heading">最近</p>
          <AppDropdownMenuItem
            v-for="entry in agent.recent"
            :key="entry.key"
            density="sm"
            item-class="agent-menu-item"
            :active="Boolean(entry.live) && entry.live?.id === agent.activeId"
            :aria-label="`查看${entry.title}`"
            @select="select(entry)"
          >
            <span class="min-w-0 flex-1 truncate">{{ entry.title }}</span>
            <span v-if="entry.live?.running" class="agent-menu-meta">{{
              entry.live.compacting ? '压缩中' : '生成中'
            }}</span>
          </AppDropdownMenuItem>
          <hr v-if="agent.recent.length" class="agent-menu-separator" />
          <AppDropdownMenuItem density="sm" item-class="agent-menu-item" @select="navigation.agentView = 'history'">
            <span class="i-mingcute-history-line size-4 shrink-0" aria-hidden="true" />全部历史
          </AppDropdownMenuItem>
        </AppDropdownMenu>
        <span class="flex-1" />
        <AppTooltip text="新建会话">
          <AppButton
            icon
            size="sm"
            variant="ghost"
            aria-label="新建会话"
            :disabled="!agent.connected || agent.creating"
            @click="create"
          >
            <span class="i-mingcute-add-line size-4" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
      </template>
      <AppDropdownMenu align="end" content-size="sm" @close-auto-focus="focusRename">
        <template #trigger>
          <AppTooltip text="更多会话操作">
            <AppButton icon size="sm" variant="ghost" aria-label="更多会话操作">
              <span class="i-mingcute-more-1-line size-4" aria-hidden="true" />
            </AppButton>
          </AppTooltip>
        </template>
        <AppDropdownMenuItem
          density="sm"
          item-class="agent-menu-item"
          :disabled="!agent.connected || agent.creating"
          @select="createIndependent"
        >
          <span class="i-mingcute-add-line size-4 shrink-0" aria-hidden="true" />新建独立会话
        </AppDropdownMenuItem>
        <AppDropdownMenuItem density="sm" item-class="agent-menu-item" :disabled="!renamable" @select="startRename">
          <span class="i-mingcute-edit-line size-4 shrink-0" aria-hidden="true" />重命名
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          density="sm"
          item-class="agent-menu-item"
          :disabled="!agent.connected || agent.creating"
          @select="navigation.agentView = 'settings'"
        >
          <span class="i-mingcute-settings-6-line size-4 shrink-0" aria-hidden="true" />会话设置
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          density="sm"
          item-class="agent-menu-item"
          :disabled="!agent.connected || !agent.active || !!agent.active.readonly || agent.active.running"
          @select="agent.perform(() => getDesktopApi().agentHost.request('compact', { id: agent.activeId! }))"
        >
          <span class="i-mingcute-minimize-line size-4 shrink-0" aria-hidden="true" />压缩对话
        </AppDropdownMenuItem>
        <hr class="agent-menu-separator" />
        <AppDropdownMenuItem density="sm" item-class="agent-menu-item" @select="navigation.auxiliaryOpen = false">
          <span class="i-mingcute-close-line size-4 shrink-0" aria-hidden="true" />关闭会话视图
        </AppDropdownMenuItem>
      </AppDropdownMenu>
    </header>
    <div v-if="!agent.connected" class="agent-body agent-start">
      <p>{{ agent.connecting ? '正在连接会话服务…' : '会话服务已断开' }}</p>
      <AppButton v-if="!agent.connecting" variant="ghost" @click="agent.connect">重新连接</AppButton>
    </div>
    <SessionHistory
      v-else-if="navigation.agentView === 'history'"
      @select="navigation.agentView = 'chat'"
      @branch="navigation.agentView = 'branch'"
    />
    <SessionSettings v-else-if="navigation.agentView === 'settings'" />
    <template v-else>
      <div v-if="branch" role="status" class="agent-branch-caption">
        <div class="agent-branch-caption-head">
          <span class="i-mingcute-git-branch-line size-3.5 shrink-0" aria-hidden="true" />
          <span class="agent-branch-caption-label">另一分支，只读</span>
          <span class="flex-1" />
          <AppTooltip
            v-if="!agent.active!.readonly"
            :text="agent.active!.running ? '生成结束后才能切换分支' : undefined"
          >
            <AppButton size="xs" variant="outline" :disabled="agent.active!.running" @click="switchToBranch"
              >切到这个分支</AppButton
            >
          </AppTooltip>
        </div>
        <div v-if="branchMessage?.branch" class="agent-branch-caption-meta">
          <span>消息版本 {{ branchMessage.branch.index }}/{{ branchMessage.branch.total }}</span>
          <span aria-hidden="true">·</span>
          <span class="agent-title-text" :title="branchMessage.text">{{ branchMessage.text }}</span>
        </div>
      </div>
      <SessionSearchBar
        v-if="located"
        :query="search.query.trim()"
        :position="position"
        :total="hits.length"
        @step="step"
        @back="navigation.agentView = 'history'"
        @close="closeSearch"
      />
      <BranchPreview
        v-if="branch"
        :session="agent.active!"
        :branch="branch"
        :search="transcriptSearch!"
        :visible="props.visible"
      />
      <template v-else>
        <div ref="body" class="agent-body agent-message-scroll">
          <div class="agent-column">
            <p v-if="agent.active?.readonly" role="status" class="agent-readonly">
              <span class="i-mingcute-lock-line size-4 shrink-0" aria-hidden="true" />
              <span>只读历史：{{ agent.active.readonly.message }}</span>
            </p>
            <div
              v-if="!agent.active?.messages.length && !agent.activeOutgoing.length && !agent.active?.queued?.length"
              class="agent-start"
            >
              <h3>从一个想法开始</h3>
              <p>讨论情节、推敲人物，或继续眼前这一章。</p>
              <AppButton
                v-if="agent.connected && !agent.state?.models.length"
                variant="primary"
                size="sm"
                @click="settings.openPanel('llm')"
                >配置模型</AppButton
              >
            </div>
            <MessageList
              v-if="agent.active"
              :key="agent.active.id"
              :session="agent.active"
              :visible="props.visible"
              :viewport="body"
              :memory="transcriptMemory(agent.active.id)"
              :approvals="approvals"
              :outgoing="agent.activeOutgoing"
              :supports-images="agent.supportsImages"
              :search="transcriptSearch"
              @approve="approve"
              @retry="agent.retryOutgoing"
              @discard="agent.discardOutgoing"
              @recall-queued="agent.recallQueued"
              @edit-message="requestEditMessage"
              @switch-branch="requestSwitchBranch"
              @open-model-settings="openModelSettings"
            />
          </div>
        </div>
        <PendingReviewCard v-if="agent.active" />
        <div v-if="banner" class="agent-banner-dock">
          <div
            class="agent-banner agent-column"
            :class="banner.level === 'info' ? 'is-info' : 'is-error'"
            :role="banner.level === 'info' ? 'status' : 'alert'"
          >
            <span
              :class="banner.level === 'info' ? 'i-mingcute-information-line' : 'i-mingcute-warning-line'"
              class="agent-banner-icon shrink-0"
              aria-hidden="true"
            />
            <span class="agent-banner-text">{{ banner.formatted.summary }}</span>
            <AppButton
              v-if="banner.formatted.needsModelSettings"
              type="button"
              size="xs"
              variant="ghost"
              @click="openModelSettings"
              >模型设置</AppButton
            >
            <AppTooltip text="关闭提示">
              <AppButton type="button" icon size="xs" variant="ghost" aria-label="关闭提示" @click="agent.dismissError">
                <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
              </AppButton>
            </AppTooltip>
          </div>
        </div>
        <MessageComposer />
      </template>
    </template>
    <AppAlertDialog
      v-model:open="branchConfirmOpen"
      title="撤回待审修改并继续？"
      :description="`当前分支还有 ${pendingReviewCount} 处待接受修改尚未处理，继续将一并拒绝这 ${pendingReviewCount} 处修改。`"
      confirm-label="拒绝并继续"
      @confirm="confirmBranchAction"
    />
    <div v-if="banner && (!agent.connected || navigation.agentView !== 'chat')" class="agent-banner-dock is-subpage">
      <div
        class="agent-banner agent-column"
        :class="banner.level === 'info' ? 'is-info' : 'is-error'"
        :role="banner.level === 'info' ? 'status' : 'alert'"
      >
        <span
          :class="banner.level === 'info' ? 'i-mingcute-information-line' : 'i-mingcute-warning-line'"
          class="agent-banner-icon shrink-0"
          aria-hidden="true"
        />
        <span class="agent-banner-text">{{ banner.formatted.summary }}</span>
        <AppTooltip text="关闭提示">
          <AppButton type="button" icon size="xs" variant="ghost" aria-label="关闭提示" @click="agent.dismissError">
            <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
      </div>
    </div>
  </section>
</template>

<style lang="scss">
.agent-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--surface);
  color: var(--foreground);
  font-size: var(--ui-font-size);
  // 消息和输入框共用一列；协作栏拖宽后内容居中，不随栏宽无限拉长。
  --agent-column: 46rem;
}
/* 标题栏：标题即会话切换入口，右侧只留新建和更多。 */
.agent-header {
  display: flex;
  height: 36px;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
  padding: 0 6px 0 4px;
  border-bottom: 1px solid var(--border-subtle);
}
.agent-title-button {
  display: flex;
  min-width: 0;
  max-width: calc(100% - 64px);
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-control-sm);
  background: transparent;
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 600;
  cursor: pointer;
}
.agent-title-button:hover:not(:disabled),
.agent-title-button[data-state='open'] {
  background: var(--surface-hover);
}
.agent-title-button:disabled {
  cursor: default;
  opacity: 0.6;
}
.agent-title-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-title-input {
  min-width: 0;
  flex: 1;
}
.agent-back {
  flex-shrink: 0;
}
.agent-header-subtitle {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  margin: 0;
  margin-left: 6px;
  font-size: var(--ui-font-size);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-branch-caption {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 2px;
  padding: 6px 10px 6px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-muted);
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.agent-branch-caption-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.agent-branch-caption-label {
  color: var(--foreground);
  font-weight: 500;
  white-space: nowrap;
}
.agent-branch-caption-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding-left: 20px;
  white-space: nowrap;
}
.agent-menu-heading {
  margin: 0;
  padding: 4px 10px 2px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.agent-menu-item {
  display: flex !important;
  align-items: center;
  gap: 8px;
  min-width: 12rem;
}
.agent-menu-meta {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.agent-menu-separator {
  margin: 4px 0;
  border: 0;
  border-top: 1px solid var(--border-subtle);
}
.agent-message-scroll {
  overflow-anchor: none;
}
.agent-body > .agent-column {
  display: flex;
  min-height: 100%;
  flex-direction: column;
}
.agent-readonly {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 0 16px;
  padding: 10px 12px;
  border-radius: var(--radius-control);
  background: var(--surface-muted);
  color: var(--muted-foreground);
  line-height: 1.6;
}
.agent-banner-dock {
  flex-shrink: 0;
  padding: 4px 16px 2px;
}
.agent-banner-dock.is-subpage {
  padding: 4px 16px 10px;
}
.agent-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 6px 5px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: calc(var(--radius-overlay) * 2);
  background: var(--popover);
  box-shadow: var(--shadow-float);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
}
.agent-banner.is-error {
  border-color: color-mix(in srgb, var(--destructive) 36%, var(--border));
  background: color-mix(in srgb, var(--destructive) 6%, var(--popover));
}
.agent-banner-icon {
  width: 15px;
  height: 15px;
  color: var(--muted-foreground);
}
.agent-banner.is-error .agent-banner-icon {
  color: var(--destructive);
}
.agent-banner-text {
  flex: 1;
  min-width: 0;
  color: var(--foreground);
  overflow-wrap: anywhere;
}
</style>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import type { EditMode, ModelRef, SessionSkillItem } from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import { AppForm } from '@/components/AppForm';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { AppTextarea } from '@/components/AppTextarea';
import { AppTooltip } from '@/components/AppTooltip';
import { useCreationStore } from '@/features/creation';
import { useSettingsStore } from '@/features/settings';
import { getDesktopApi } from '@/utils/desktop-api';

import { extractTransferFiles, hasDraggedFiles } from '../session/attachments';
import {
  buildMentionCandidates,
  filterMentionCandidates,
  matchDraftMention,
  removeMentionToken,
  type MentionCandidate
} from '../session/references';
import { applySkillCompletion, filterSessionSkills, matchDraftSkillSlash } from '../skills';
import { useAgentStore } from '../store';
import ComposerAttachmentsBar from './ComposerAttachmentsBar.vue';
import ComposerMentionMenu from './ComposerMentionMenu.vue';
import ComposerQuoteChip from './ComposerQuoteChip.vue';
import ComposerSkillMenu from './ComposerSkillMenu.vue';
import SessionUsage from './SessionUsage.vue';
import VectorIndexEntry from './VectorIndexEntry.vue';

const agent = useAgentStore();
const creation = useCreationStore();
const settings = useSettingsStore();
const textarea = ref<InstanceType<typeof AppTextarea>>();
const caret = ref(0);
const dragDepth = ref(0);
watch(
  () => agent.composerFocusVersion,
  async () => {
    await nextTick();
    textarea.value?.focus();
  }
);
const editable = computed(() => agent.connected && !agent.active?.readonly);
const draggingFiles = computed(() => editable.value && dragDepth.value > 0);
const current = computed(() => (agent.active ? agent.active.model : agent.selectedModel));
const modelKey = computed(() =>
  current.value ? JSON.stringify({ provider: current.value.provider, id: current.value.id }) : ''
);
/** 会话用的模型可能已从配置里删掉，这时仍显示它的 ID。 */
const modelPlaceholder = computed(() => (current.value ? `${current.value.id}（未配置）` : '选择模型'));
const placeholder = computed(() => {
  if (agent.preparing) return '正在准备发送，可以先写下一条消息';
  if (agent.active?.readonly) return '只读历史不能继续对话';
  if (agent.active?.compacting) return '正在压缩，可以先写下下一条消息';
  return agent.active?.running
    ? 'Enter 插话，Ctrl + Shift + Enter 稍后处理'
    : '写下想讨论或推进的事，Enter 发送，Shift + Enter 换行';
});
const hasPayload = computed(() => Boolean(agent.draft.trim() || agent.draftAttachments.length > 0));
const canQueueWhileRunning = computed(() =>
  Boolean(
    agent.active?.running &&
    !agent.active.compacting &&
    editable.value &&
    hasPayload.value &&
    !agent.imageAttachmentBlocked
  )
);
const canSend = computed(() =>
  Boolean(editable.value && hasPayload.value && !agent.imageAttachmentBlocked && (agent.active || agent.selectedModel))
);

const availableSkills = ref<SessionSkillItem[]>([]);
const activeSkillIndex = ref(0);
const dismissedQuery = ref<string | null>(null);
const skillsLoaded = ref(false);
let skillLoadVersion = 0;

const slashMatch = computed(() => (editable.value ? matchDraftSkillSlash(agent.draft) : null));
const filteredSkills = computed(() =>
  slashMatch.value ? filterSessionSkills(availableSkills.value, slashMatch.value.query) : []
);
const skillMenuOpen = computed(() => {
  if (!slashMatch.value || !skillsLoaded.value) return false;
  if (dismissedQuery.value !== null && dismissedQuery.value === slashMatch.value.query) return false;
  return filteredSkills.value.length > 0 || slashMatch.value.query === '';
});

const canMention = computed(() => Boolean(editable.value && agent.scope && agent.scope === creation.workId));
const mentionCandidates = computed(() =>
  canMention.value ? buildMentionCandidates(agent.scope!, creation.entries) : []
);
const activeMentionIndex = ref(0);
const dismissedMentionKey = ref<string | null>(null);
const mentionMatch = computed(() =>
  canMention.value && !slashMatch.value ? matchDraftMention(agent.draft, caret.value) : null
);
const mentionKey = computed(() =>
  mentionMatch.value ? `${mentionMatch.value.start}:${mentionMatch.value.query}` : null
);
const filteredMentions = computed(() =>
  mentionMatch.value ? filterMentionCandidates(mentionCandidates.value, mentionMatch.value.query) : []
);
const selectedReferenceIds = computed(() => new Set(agent.draftReferences.map(item => item.entryId)));
const mentionMenuOpen = computed(() => {
  if (!mentionMatch.value) return false;
  if (dismissedMentionKey.value !== null && dismissedMentionKey.value === mentionKey.value) return false;
  return true;
});

function syncCaret() {
  const element = textarea.value?.getElement();
  caret.value = element ? (element.selectionStart ?? agent.draft.length) : agent.draft.length;
}

watch(
  () => agent.draft,
  () => syncCaret()
);

watch(mentionKey, nextKey => {
  activeMentionIndex.value = 0;
  if (nextKey === null || (dismissedMentionKey.value !== null && nextKey !== dismissedMentionKey.value)) {
    dismissedMentionKey.value = null;
  }
});

async function selectMention(candidate: MentionCandidate) {
  const match = mentionMatch.value;
  if (!match) return;
  agent.addReference(candidate.reference);
  const replaced = removeMentionToken(agent.draft, match);
  agent.draft = replaced.text;
  caret.value = replaced.caret;
  dismissedMentionKey.value = null;
  await nextTick();
  const element = textarea.value?.getElement();
  textarea.value?.focus();
  element?.setSelectionRange(replaced.caret, replaced.caret);
}

async function triggerMention() {
  if (!canMention.value) return;
  const element = textarea.value?.getElement();
  const start = element?.selectionStart ?? agent.draft.length;
  const end = element?.selectionEnd ?? start;
  const before = agent.draft.slice(0, start);
  const after = agent.draft.slice(end);
  const needsSpace = before.length > 0 && /[\p{L}\p{N}_]$/u.test(before);
  const inserted = needsSpace ? ' @' : '@';
  const nextCaret = before.length + inserted.length;
  agent.draft = `${before}${inserted}${after}`;
  caret.value = nextCaret;
  dismissedMentionKey.value = null;
  await nextTick();
  textarea.value?.focus();
  textarea.value?.getElement()?.setSelectionRange(nextCaret, nextCaret);
}

function onPaste(event: ClipboardEvent) {
  if (!editable.value) return;
  const files = extractTransferFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  void agent.addBrowserFiles(files, '粘贴图片');
}

function onDragEnter(event: DragEvent) {
  if (!editable.value || !hasDraggedFiles(event)) return;
  event.preventDefault();
  dragDepth.value += 1;
}

function onDragOver(event: DragEvent) {
  if (!editable.value || !hasDraggedFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

function onDragLeave(event: DragEvent) {
  if (!editable.value || dragDepth.value === 0) return;
  if (hasDraggedFiles(event)) event.preventDefault();
  dragDepth.value = Math.max(0, dragDepth.value - 1);
}

function onDrop(event: DragEvent) {
  dragDepth.value = 0;
  if (!editable.value || !hasDraggedFiles(event)) return;
  event.preventDefault();
  const files = extractTransferFiles(event.dataTransfer);
  if (files.length) void agent.addBrowserFiles(files, '附件');
}

async function refreshSkills() {
  if (!agent.connected) return;
  const version = ++skillLoadVersion;
  try {
    const client = getDesktopApi().agentHost;
    let items: SessionSkillItem[];
    if (agent.active) {
      items = await client.request('sessionSkills', { id: agent.active.id });
    } else {
      const snapshot = await client.request('listSkills', { workId: agent.scope });
      items = snapshot.skills
        .filter(skill => skill.enabled && !skill.overriddenByWork)
        .map(skill => ({
          name: skill.name,
          description: skill.description,
          scope: skill.scope,
          disableModelInvocation: skill.disableModelInvocation
        }));
    }
    if (version !== skillLoadVersion) return;
    availableSkills.value = items;
    skillsLoaded.value = true;
  } catch {
    if (version !== skillLoadVersion) return;
    availableSkills.value = [];
    skillsLoaded.value = false;
  }
}

watch(
  [() => Boolean(slashMatch.value), () => agent.active?.id, () => agent.scope, () => agent.connected],
  ([hasSlash]) => {
    if (hasSlash) void refreshSkills();
  },
  { immediate: true }
);

watch(
  () => slashMatch.value?.query,
  query => {
    activeSkillIndex.value = 0;
    if (query === undefined || (dismissedQuery.value !== null && query !== dismissedQuery.value)) {
      dismissedQuery.value = null;
    }
  }
);

async function selectSkill(item: SessionSkillItem) {
  agent.draft = applySkillCompletion(agent.draft, item.name);
  dismissedQuery.value = null;
  await nextTick();
  textarea.value?.focus();
}

function openSkillSettings() {
  dismissedQuery.value = slashMatch.value?.query ?? '';
  settings.openPanel('skills');
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (mentionMenuOpen.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismissedMentionKey.value = mentionKey.value;
      return;
    }
    if (filteredMentions.value.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeMentionIndex.value = (activeMentionIndex.value + 1) % filteredMentions.value.length;
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeMentionIndex.value =
          (activeMentionIndex.value - 1 + filteredMentions.value.length) % filteredMentions.value.length;
        return;
      }
      if (
        event.key === 'Tab' ||
        (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey)
      ) {
        event.preventDefault();
        void selectMention(filteredMentions.value[activeMentionIndex.value]!);
        return;
      }
    }
  }
  if (skillMenuOpen.value) {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismissedQuery.value = slashMatch.value?.query ?? '';
      return;
    }
    if (filteredSkills.value.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeSkillIndex.value = (activeSkillIndex.value + 1) % filteredSkills.value.length;
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeSkillIndex.value =
          (activeSkillIndex.value - 1 + filteredSkills.value.length) % filteredSkills.value.length;
        return;
      }
      if (
        event.key === 'Tab' ||
        (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey)
      ) {
        event.preventDefault();
        void selectSkill(filteredSkills.value[activeSkillIndex.value]!);
        return;
      }
    }
  }
  // Enter 发送或插话，Ctrl + Shift + Enter 稍后处理；Shift + Enter 留给换行。
  if (event.key !== 'Enter' || event.altKey || (event.ctrlKey || event.metaKey) !== event.shiftKey) return;
  event.preventDefault();
  void agent.send(event.shiftKey ? 'followUp' : 'steer');
}
const modes: { value: EditMode; label: string }[] = [
  { value: 'discuss', label: '讨论' },
  { value: 'review', label: '审阅' },
  { value: 'direct', label: '直接修改' }
];
function model(value: string) {
  if (value === 'configure') {
    settings.openPanel('llm');
    return;
  }
  const chosen: ModelRef = JSON.parse(value);
  if (agent.active)
    void agent.perform(() => getDesktopApi().agentHost.request('model', { id: agent.activeId!, model: chosen }));
  else agent.selectedModel = chosen;
}
function mode(value: string) {
  const next = value as EditMode;
  if (agent.active)
    void agent.perform(() => getDesktopApi().agentHost.request('mode', { id: agent.activeId!, mode: next }));
  else agent.composeMode = next;
}
</script>

<template>
  <AppForm class="agent-composer" :disabled="!editable" @submit="agent.send('steer')">
    <div v-for="item in agent.failedDrafts" :key="item.key" class="agent-column mb-1 grid gap-1 text-sm" role="alert">
      <span class="truncate">{{ item.draft.text || item.draft.attachments.map(file => file.name).join('、') }}</span>
      <div class="flex items-center gap-1">
        <span class="min-w-0 flex-1 truncate">发送失败：{{ item.error }}</span>
        <AppButton type="button" size="xs" variant="ghost" @click="agent.removeFailedDraft(item)">移除</AppButton>
        <AppButton
          type="button"
          size="xs"
          variant="ghost"
          :disabled="!agent.canRestoreDraft"
          @click="agent.editFailedDraft(item)"
          >重新编辑</AppButton
        >
        <AppButton
          type="button"
          size="xs"
          variant="ghost"
          :disabled="agent.preparing || agent.active?.compacting"
          @click="agent.retryDraft(item)"
          >重试</AppButton
        >
      </div>
    </div>
    <div class="agent-composer-anchor agent-column">
      <ComposerMentionMenu
        v-if="mentionMenuOpen && mentionMatch"
        :items="filteredMentions"
        :active-index="activeMentionIndex"
        :query="mentionMatch.query"
        :selected-ids="selectedReferenceIds"
        @select="selectMention"
        @hover="activeMentionIndex = $event"
      />
      <ComposerSkillMenu
        v-else-if="skillMenuOpen && slashMatch"
        :items="filteredSkills"
        :active-index="activeSkillIndex"
        :query="slashMatch.query"
        @select="selectSkill"
        @hover="activeSkillIndex = $event"
        @open-settings="openSkillSettings"
      />
      <div
        class="agent-composer-box"
        :class="{ 'is-dragover': draggingFiles }"
        @paste="onPaste"
        @dragenter="onDragEnter"
        @dragover="onDragOver"
        @dragleave="onDragLeave"
        @drop="onDrop"
      >
        <ComposerQuoteChip v-if="agent.quotedSelection" :quote="agent.quotedSelection" @remove="agent.clearQuote()" />
        <ComposerAttachmentsBar
          :references="agent.draftReferences"
          :attachments="agent.draftAttachments"
          :session-handle-id="agent.activeId"
          :image-blocked="agent.imageAttachmentBlocked"
          @remove-reference="agent.removeReference"
          @remove-attachment="agent.removeDraftAttachment"
        />
        <AppTextarea
          ref="textarea"
          v-model="agent.draft"
          aria-label="消息"
          :rows="2"
          variant="plain"
          resize="auto"
          :placeholder="placeholder"
          @keydown="onKeydown"
          @input="syncCaret"
          @click="syncCaret"
          @keyup="syncCaret"
          @select="syncCaret"
          @focus="syncCaret"
        />
        <div class="agent-composer-tools">
          <div class="agent-composer-tools-start">
            <AppTooltip text="添加附件">
              <AppButton
                type="button"
                icon
                size="sm"
                variant="ghost"
                aria-label="添加附件"
                :disabled="!editable"
                @click="agent.pickAttachments()"
              >
                <span class="i-mingcute-attachment-line size-4" aria-hidden="true" />
              </AppButton>
            </AppTooltip>
            <AppTooltip v-if="canMention" text="引用作品条目 (@)">
              <AppButton type="button" icon size="sm" variant="ghost" aria-label="引用作品条目" @click="triggerMention">
                <span class="i-mingcute-at-line size-4" aria-hidden="true" />
              </AppButton>
            </AppTooltip>
          </div>
          <div class="agent-composer-tools-end">
            <AppTooltip
              v-if="agent.preparing || !agent.active?.running"
              :text="agent.preparing ? '正在准备发送' : '发送 (Enter)'"
            >
              <AppButton
                class="agent-send-button"
                type="submit"
                icon
                size="sm"
                variant="primary"
                :aria-label="agent.preparing ? '正在准备发送' : '发送'"
                :aria-busy="agent.preparing"
                :disabled="agent.preparing || !canSend"
              >
                <span v-if="agent.preparing" class="i-mingcute-loading-line size-4 animate-spin" aria-hidden="true" />
                <span v-else class="i-mingcute-send-plane-line size-4" aria-hidden="true" />
              </AppButton>
            </AppTooltip>
            <template v-if="agent.active?.running">
              <template v-if="canQueueWhileRunning && !agent.preparing">
                <AppTooltip text="稍后处理 (Ctrl+Shift+Enter)">
                  <AppButton
                    type="button"
                    icon
                    size="sm"
                    variant="ghost"
                    aria-label="稍后处理"
                    @click="agent.send('followUp')"
                  >
                    <span class="i-mingcute-time-line size-4" aria-hidden="true" />
                  </AppButton>
                </AppTooltip>
                <AppTooltip text="立即插话 (Enter)">
                  <AppButton
                    class="agent-send-button"
                    type="submit"
                    icon
                    size="sm"
                    variant="secondary"
                    aria-label="立即插话"
                  >
                    <span class="i-mingcute-arrow-up-line size-4" aria-hidden="true" />
                  </AppButton>
                </AppTooltip>
              </template>
              <AppTooltip :text="agent.active.compacting ? '停止压缩' : '停止生成'">
                <AppButton
                  type="button"
                  icon
                  size="sm"
                  variant="ghost"
                  :aria-label="agent.active.compacting ? '停止压缩' : '停止生成'"
                  @click="agent.perform(() => getDesktopApi().agentHost.request('cancel', { id: agent.activeId! }))"
                  ><span class="i-mingcute-stop-fill size-4" aria-hidden="true"
                /></AppButton>
              </AppTooltip>
            </template>
          </div>
        </div>
      </div>
    </div>
    <div class="agent-composer-meta agent-column">
      <div class="agent-composer-meta-start">
        <AppSelect
          aria-label="会话模型"
          variant="ghost"
          content-size="md"
          class="agent-model-picker"
          :disabled="agent.active?.running || agent.preparing"
          :model-value="modelKey"
          :placeholder="modelPlaceholder"
          @update:model-value="model"
        >
          <AppSelectItem
            v-for="item in agent.state?.models"
            :key="JSON.stringify([item.provider, item.id])"
            :value="JSON.stringify({ provider: item.provider, id: item.id })"
          >
            {{ item.name }}
            <template v-if="item.supportsImages" #hint>图片</template>
          </AppSelectItem>
          <AppSelectItem value="configure">配置模型…</AppSelectItem>
        </AppSelect>
        <AppSelect
          aria-label="修改模式"
          variant="ghost"
          content-size="sm"
          class="agent-mode-picker"
          :model-value="agent.active ? agent.active.mode : agent.composeMode"
          @update:model-value="mode"
        >
          <AppSelectItem v-for="item in modes" :key="item.value" :value="item.value">{{ item.label }}</AppSelectItem>
        </AppSelect>
        <span v-if="agent.active?.compacting" role="status" class="agent-composer-status">正在压缩…</span>
      </div>
      <div v-if="agent.active || agent.scope" class="agent-composer-meta-end">
        <SessionUsage v-if="agent.active" :key="agent.active.id" :usage="agent.active.usage" />
        <VectorIndexEntry v-if="agent.scope" :work-id="agent.scope" />
      </div>
    </div>
  </AppForm>
</template>

<style lang="scss">
/* 输入区：大圆角输入框，模型与模式是无边框文字菜单。 */
.agent-composer {
  flex-shrink: 0;
  margin: 0;
  padding: 4px 16px 12px;
}
.agent-composer-meta {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.agent-composer-meta-start {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
  gap: 4px;
}
.agent-composer-meta-end {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.agent-composer-meta .app-select-trigger-ghost {
  min-height: 28px;
  padding: 3px 6px;
  gap: 4px;
  font-size: var(--ui-caption-size);
  line-height: 18px;
}
.agent-composer-status {
  flex-shrink: 0;
  white-space: nowrap;
}
.agent-composer-anchor {
  position: relative;
}
.agent-composer-box {
  overflow: hidden;
  border: 1px solid var(--input-border);
  border-radius: calc(var(--radius-overlay) * 2);
  background: var(--input);
  transition: border-color 150ms ease-out;
}
.agent-composer-box:hover {
  border-color: var(--input-hover-border);
}
.agent-composer-box:focus-within,
.agent-composer-box.is-dragover {
  border-color: var(--ring);
}
.agent-composer-box.is-dragover {
  background: var(--surface-hover);
}
.agent-composer textarea {
  min-height: 3.5rem;
  max-height: 14rem;
  padding: 12px 14px 4px;
  font-size: 14px;
  line-height: 1.7;
}
.agent-composer-tools {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 8px 8px 6px;
}
.agent-composer-tools-start,
.agent-composer-tools-end {
  display: flex;
  align-items: center;
  gap: 2px;
}
.agent-composer-tools-end {
  flex-shrink: 0;
  margin-left: auto;
}
.agent-model-picker {
  min-width: 0;
  flex: 0 1 auto;
}
.agent-mode-picker {
  flex-shrink: 0;
}
.agent-send-button {
  border-radius: var(--radius-pill);
}
</style>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

import type {
  ChatAttachment,
  ChatEntryReference,
  EditorContext,
  MessageAttachmentInput,
  MessageBranch,
  SkillInvocationView
} from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import type { AppImagePreviewItem } from '@/components/AppImagePreview';
import { AppTextarea } from '@/components/AppTextarea';
import { AppTooltip } from '@/components/AppTooltip';
import { getDesktopApi, hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import {
  draftFromBrowserFile,
  draftFromExistingAttachment,
  draftFromSelectedFile,
  extractTransferFiles,
  hasDraggedFiles,
  revokeDraftAttachment,
  revokeDraftAttachments,
  toPlainAttachmentInputs,
  validateAttachmentAddition,
  type DraftAttachment
} from '../session/attachments';
import { toPlainEntryReferences } from '../session/references';
import { formatSkillPrompt } from '../skills';
import ComposerAttachmentsBar from './ComposerAttachmentsBar.vue';
import EditorContextBadge from './EditorContextBadge.vue';
import MessageActions from './MessageActions.vue';
import MessageAttachments from './MessageAttachments.vue';
import SkillBadge from './SkillBadge.vue';

export interface EditMessagePayload {
  entryId: string;
  text: string;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: MessageAttachmentInput[];
}

const props = defineProps<{
  entryId?: string;
  sessionHandleId?: string;
  sessionId?: string | null;
  text: string;
  compacted?: boolean;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: ChatAttachment[];
  skill?: SkillInvocationView;
  branch?: MessageBranch;
  readonly?: boolean;
  busy?: boolean;
  supportsImages?: boolean;
  alwaysShowActions?: boolean;
}>();

const emit = defineEmits<{
  editMessage: [payload: EditMessagePayload];
  switchBranch: [leafId: string];
  previewImages: [payload: { items: AppImagePreviewItem[]; index: number }];
}>();

const draft = defineModel<string | null>('draft', { default: null });
/** 选区引用块是否展开；由列表保存，滚出视口再回来时不变。 */
const quoteOpen = defineModel<boolean>('quoteOpen', { default: false });
const editing = computed(() => draft.value !== null);
const editor = ref<InstanceType<typeof AppTextarea>>();
const rawPrompt = computed(() => formatSkillPrompt(props.text, props.skill));

const editReferences = ref<ChatEntryReference[]>([]);
const editAttachments = ref<DraftAttachment[]>([]);
const editError = ref('');
const dragDepth = ref(0);
let editInitialized = false;

function initEditExtras() {
  revokeDraftAttachments(editAttachments.value);
  editReferences.value = props.references?.length ? toPlainEntryReferences(props.references) : [];
  editAttachments.value = props.attachments?.length ? props.attachments.map(draftFromExistingAttachment) : [];
  editError.value = '';
  dragDepth.value = 0;
  editInitialized = true;
}

function clearEditExtras() {
  revokeDraftAttachments(editAttachments.value);
  editReferences.value = [];
  editAttachments.value = [];
  editError.value = '';
  dragDepth.value = 0;
  editInitialized = false;
}

watch(
  editing,
  isEditing => {
    if (isEditing && !editInitialized) initEditExtras();
    else if (!isEditing && editInitialized) clearEditExtras();
  },
  { immediate: true }
);

onBeforeUnmount(() => clearEditExtras());

const editImageBlocked = computed(
  () => editAttachments.value.some(item => item.kind === 'image') && props.supportsImages === false
);
const canSubmitEdit = computed(() =>
  Boolean((draft.value?.trim() || editAttachments.value.length > 0) && !editImageBlocked.value && !props.busy)
);

async function startEdit() {
  initEditExtras();
  draft.value = rawPrompt.value;
  await nextTick();
  editor.value?.focus();
}

function cancelEdit() {
  clearEditExtras();
  draft.value = null;
}

function removeEditReference(entryId: string) {
  editReferences.value = editReferences.value.filter(item => item.entryId !== entryId);
}

function removeEditAttachment(localId: string) {
  const target = editAttachments.value.find(item => item.localId === localId);
  if (target) revokeDraftAttachment(target);
  editAttachments.value = editAttachments.value.filter(item => item.localId !== localId);
  editError.value = '';
}

function appendEditAttachments(items: DraftAttachment[]) {
  if (!items.length) return;
  const validation = validateAttachmentAddition(editAttachments.value.length, items);
  if (validation) {
    revokeDraftAttachments(items);
    editError.value = validation;
    return;
  }
  editError.value = '';
  editAttachments.value = [...editAttachments.value, ...items];
}

async function pickEditAttachments() {
  if (!hasDesktopApi()) return;
  const pick = getDesktopApi().agentHost.selectAttachments;
  if (!pick) return;
  editError.value = '';
  try {
    const picked = await pick();
    if (!picked?.length) return;
    appendEditAttachments(picked.map(draftFromSelectedFile));
  } catch (cause) {
    editError.value = toErrorMessage(cause);
  }
}

async function addEditBrowserFiles(files: readonly File[], fallbackBaseName: string) {
  if (!files.length) return;
  const pathForFile = hasDesktopApi() ? getDesktopApi().agentHost.pathForFile : undefined;
  const built: DraftAttachment[] = [];
  try {
    for (const file of files) built.push(await draftFromBrowserFile(file, pathForFile, fallbackBaseName));
    appendEditAttachments(built);
  } catch (cause) {
    revokeDraftAttachments(built);
    editError.value = toErrorMessage(cause);
  }
}

function onEditPaste(event: ClipboardEvent) {
  const files = extractTransferFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  void addEditBrowserFiles(files, '粘贴图片');
}

function onEditDragEnter(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  dragDepth.value += 1;
}

function onEditDragOver(event: DragEvent) {
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

function onEditDragLeave(event: DragEvent) {
  if (dragDepth.value === 0) return;
  if (hasDraggedFiles(event)) event.preventDefault();
  dragDepth.value = Math.max(0, dragDepth.value - 1);
}

function onEditDrop(event: DragEvent) {
  dragDepth.value = 0;
  if (!hasDraggedFiles(event)) return;
  event.preventDefault();
  const files = extractTransferFiles(event.dataTransfer);
  if (files.length) void addEditBrowserFiles(files, '附件');
}

function submitEdit() {
  const next = draft.value?.trim() ?? '';
  if (!canSubmitEdit.value || !props.entryId) return;
  const nextReferences = editReferences.value.length ? toPlainEntryReferences(editReferences.value) : undefined;
  const nextAttachments = editAttachments.value.length
    ? toPlainAttachmentInputs(editAttachments.value.map(item => item.input))
    : undefined;
  clearEditExtras();
  draft.value = null;
  emit('editMessage', {
    entryId: props.entryId,
    text: next,
    editorContext: props.editorContext,
    ...(nextReferences && { references: nextReferences }),
    ...(nextAttachments && { attachments: nextAttachments })
  });
}

/** 与输入框一致：Enter 发送，Shift + Enter 换行，输入法选字时的 Enter 不发送。 */
function onEditKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing) return;
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  submitEdit();
}

function retry() {
  const nextReferences = props.references?.length ? toPlainEntryReferences(props.references) : undefined;
  const nextAttachments = props.attachments?.length
    ? props.attachments.map(item => ({ source: 'existing' as const, attachmentId: item.id }))
    : undefined;
  emit('editMessage', {
    entryId: props.entryId!,
    text: rawPrompt.value,
    editorContext: props.editorContext,
    ...(nextReferences && { references: nextReferences }),
    ...(nextAttachments && { attachments: nextAttachments })
  });
}
</script>

<template>
  <article class="agent-user" :class="{ 'is-compacted': compacted, 'is-editing': editing }" aria-label="作者">
    <div
      v-if="editing"
      class="agent-user-edit"
      :class="{ 'is-dragover': dragDepth > 0 }"
      @paste="onEditPaste"
      @dragenter="onEditDragEnter"
      @dragover="onEditDragOver"
      @dragleave="onEditDragLeave"
      @drop="onEditDrop"
    >
      <EditorContextBadge v-if="editorContext" v-model:open="quoteOpen" :context="editorContext" />
      <ComposerAttachmentsBar
        compact
        :references="editReferences"
        :attachments="editAttachments"
        :session-handle-id="sessionHandleId"
        :image-blocked="editImageBlocked"
        @remove-reference="removeEditReference"
        @remove-attachment="removeEditAttachment"
      />
      <AppTextarea
        ref="editor"
        :model-value="draft!"
        aria-label="编辑消息"
        @update:model-value="draft = $event"
        :rows="2"
        variant="plain"
        resize="auto"
        @keydown="onEditKeydown"
        @keydown.esc.prevent="cancelEdit"
      />
      <p v-if="editError" class="agent-user-edit-error" role="alert">{{ editError }}</p>
      <div class="agent-user-edit-actions">
        <AppTooltip text="添加附件">
          <AppButton type="button" icon size="xs" variant="ghost" aria-label="添加附件" @click="pickEditAttachments">
            <span class="i-mingcute-attachment-line size-3.5" aria-hidden="true" />
          </AppButton>
        </AppTooltip>
        <span class="flex-1" />
        <AppButton type="button" size="xs" variant="ghost" @click="cancelEdit">取消</AppButton>
        <AppButton type="button" size="xs" variant="primary" :disabled="!canSubmitEdit" @click="submitEdit">
          发送
        </AppButton>
      </div>
    </div>
    <div v-else class="agent-user-body">
      <EditorContextBadge v-if="editorContext" v-model:open="quoteOpen" :context="editorContext" />
      <MessageAttachments
        :references="references"
        :attachments="attachments"
        :session-handle-id="sessionHandleId"
        :session-id="sessionId"
        @preview-images="emit('previewImages', $event)"
      />
      <SkillBadge v-if="skill" :name="skill.name" />
      <div v-if="text || (!skill && !attachments?.length)" class="agent-user-text">{{ text }}</div>
      <MessageActions
        align="end"
        :copy-text="rawPrompt || undefined"
        :branch="branch"
        :can-edit="!readonly && Boolean(entryId)"
        :can-retry="!readonly && Boolean(entryId)"
        :readonly="readonly"
        :disabled="busy"
        :always-visible="alwaysShowActions"
        @edit="startEdit"
        @retry="retry"
        @switch-branch="emit('switchBranch', $event)"
      />
    </div>
  </article>
</template>

<style lang="scss">
.agent-user-edit {
  display: flex;
  width: min(100%, 34rem);
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--ring);
  border-radius: 12px;
  background: var(--input);
  transition: background-color 150ms ease-out;
}
.agent-user-edit.is-dragover {
  background: var(--surface-hover);
}
.agent-user-edit textarea {
  min-height: 3rem;
  max-height: 12rem;
  padding: 2px 4px;
  font-size: 14px;
  line-height: 1.7;
}
.agent-user-edit-error {
  margin: 0;
  color: var(--destructive);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.agent-user-edit-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
</style>

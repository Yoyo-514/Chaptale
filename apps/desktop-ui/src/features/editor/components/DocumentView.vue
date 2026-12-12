<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { EditorGroupIndex } from '@chaptale/creation/contracts';
import type { EditCommand } from '@chaptale/desktop/bridge';

import { AppButton } from '@/components/AppButton';
import { AppContextMenu, type AppContextMenuItem } from '@/components/AppContextMenu';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppDiffView } from '@/components/AppDiffView';
import { FilePreview, useCreationStore } from '@/features/creation';
import { useNotificationStore } from '@/features/notifications';
import { StoryPanel } from '@/features/story';
import { toErrorMessage } from '@/utils/desktop-api';
import { captureEditingTarget } from '@/utils/editing-target';

import AttributesPanel from '../attributes/AttributesPanel.vue';
import { useCheckStore } from '../check/store';
import { createDocumentView } from '../codemirror/view';
import { selectedText } from '../context';
import IllustrationPicker from '../illustrations/IllustrationPicker.vue';
import { useIllustrations } from '../illustrations/use-illustrations';
import { useReviewStore } from '../review/store';
import { useEditorStore } from '../store';
import type { EditorTab } from '../types';

const props = withDefaults(defineProps<{ tab: EditorTab; active: boolean; groupIndex?: EditorGroupIndex }>(), {
  groupIndex: 0
});
const editor = useEditorStore();
const check = useCheckStore();
const review = useReviewStore();
const creation = useCreationStore();
/** Agent 对这份正式文稿的待接受修改；正式稿照常编辑，修改在审阅标签中处理。 */
const pendingChange = computed(() =>
  creation.pendingEntries.find(change => change.targetId === props.tab.id && change.base !== null)
);
const host = ref<HTMLElement>();
const story = ref<InstanceType<typeof StoryPanel>>();
const compare = ref(false);
let view: ReturnType<typeof createDocumentView> | undefined;
let editingTarget: ReturnType<typeof captureEditingTarget>;
const quoteText = ref<string>();
const menu = computed<AppContextMenuItem[]>(() => [
  { id: 'undo', label: '撤销', shortcut: 'Ctrl+Z' },
  { id: 'redo', label: '重做', shortcut: 'Ctrl+Y' },
  { id: 'cut', label: '剪切', shortcut: 'Ctrl+X', separatorBefore: true },
  { id: 'copy', label: '复制', shortcut: 'Ctrl+C' },
  { id: 'paste', label: '粘贴', shortcut: 'Ctrl+V' },
  { id: 'selectAll', label: '全选', shortcut: 'Ctrl+A' },
  { id: 'quoteToChat', label: '引用到对话', disabled: !quoteText.value, separatorBefore: true },
  ...(props.tab.document?.section === 'manuscript' ? editor.reviewActions : []),
  { id: 'find', label: '查找', shortcut: 'Ctrl+F', separatorBefore: true },
  { id: 'replace', label: '替换', shortcut: 'Ctrl+H' },
  { id: 'illustration', label: '插入插图…', separatorBefore: true }
]);
const illustrations = useIllustrations(
  () => props.tab,
  () => view
);
function prepareMenu(event: MouseEvent) {
  editor.focusGroup(props.groupIndex);
  if (event.target instanceof HTMLInputElement) {
    event.target.focus();
    quoteText.value = undefined;
  } else {
    view!.focus();
    const buffer = editor.getBuffer(props.tab.id);
    quoteText.value = buffer && view ? selectedText(view.getState(), buffer.content) : undefined;
  }
  editingTarget = captureEditingTarget();
}
async function selectAction(id: string) {
  if (id === 'newReview' || id === 'appendReview') return editor.reviewChapter(props.tab.id, id);
  await nextTick();
  if (id === 'quoteToChat') {
    if (!quoteText.value) return;
    editor.quoteToChat({
      workId: props.tab.workId,
      entryId: props.tab.id,
      title: props.tab.title,
      section:
        props.tab.document?.section ??
        creation.entries.find(entry => entry.id === props.tab.id)?.section ??
        'manuscript',
      selection: quoteText.value
    });
    return;
  }
  if (id === 'find' || id === 'replace') {
    view![id]();
    return;
  }
  if (id === 'illustration') {
    illustrations.openPicker();
    return;
  }
  if ((id === 'undo' || id === 'redo') && editingTarget.element?.isContentEditable) {
    view!.focus();
    view![id]();
    return;
  }
  try {
    await editingTarget.execute(id as EditCommand);
  } catch (cause) {
    useNotificationStore().error('编辑操作失败', toErrorMessage(cause));
  }
}
function render() {
  const savedPosition = view?.getViewState() ?? editor.viewState(props.tab, props.groupIndex);
  view?.destroy();
  view = createDocumentView(host.value!, props.tab.document!.content, {
    markdown: props.tab.format === 'markdown',
    large: false,
    buffer: editor.getBuffer(props.tab.id),
    viewState: savedPosition,
    onChange: buffer => editor.updateBuffer(props.tab.id, buffer),
    onPosition: position => editor.rememberView(props.tab.workId, props.tab.id, position, props.groupIndex),
    illustrations: { ...illustrations.options, render: props.tab.format === 'markdown' }
  });
  editor.registerMountedState(props.groupIndex, props.tab.id, () => view!.getState());
}
/** 取走给本视图的定位请求：等恢复滚动位置的帧之后再定位。 */
function consumeReveal() {
  const target = view ? editor.takeReveal(props.tab.id, props.groupIndex) : null;
  if (!target) return;
  requestAnimationFrame(() => {
    if ('offset' in target) view?.goTo(target.offset);
    else if ('kind' in target) void story.value?.locate(target.kind, target.id);
    else view?.goToLine(target.line, target.from, target.to);
  });
}
onMounted(() => {
  render();
  consumeReveal();
});
watch(() => editor.reveal, consumeReveal);
onBeforeUnmount(() => {
  editor.registerMountedState(props.groupIndex, props.tab.id, null);
  if (view) {
    editor.rememberView(props.tab.workId, props.tab.id, view.getViewState(), props.groupIndex);
    view.destroy();
  }
});
watch(() => props.tab.format, render);
watch(
  () => editor.searchRequest,
  () => {
    if (props.active) view?.find();
  }
);
watch(
  () => editor.command,
  value => {
    if (props.active && value) view?.[value.name]();
  }
);
</script>

<template>
  <section class="document-view" :aria-label="tab.title">
    <div v-if="pendingChange" class="document-message" role="status">
      <span>Agent 对这份{{ tab.attributes ? '资料' : '文稿' }}有待接受的修改。</span>
      <AppButton size="xs" @click="review.reveal({ sessionId: pendingChange.sessionId, entryId: tab.id })"
        >查看修改</AppButton
      >
    </div>
    <div v-if="tab.recovery" class="document-message" role="status">
      <span>此文档有上次未保存的草稿。</span>
      <AppButton size="xs" @click="editor.restoreRecovery(tab.id)">恢复草稿</AppButton>
      <AppButton size="xs" variant="ghost" @click="editor.discardRecovery(tab.id)">放弃草稿</AppButton>
    </div>
    <div v-if="tab.saveError || tab.recoveryError" class="document-message is-error" role="alert">
      <span>{{ tab.saveError || tab.recoveryError }}</span>
      <AppButton
        v-if="!tab.conflict"
        size="xs"
        @click="tab.saveError ? editor.saveDocument(tab.id) : editor.persistRecovery(tab.id)"
        >重试</AppButton
      >
    </div>
    <div v-if="tab.conflict" class="document-message">
      <span>已保存版本发生变化，本地输入已保留。</span>
      <AppButton size="xs" @click="compare = !compare">{{ compare ? '收起对比' : '对比版本' }}</AppButton>
      <AppButton size="xs" @click="editor.acceptSaved(tab.id)">采用已保存版本</AppButton>
      <AppButton size="xs" variant="danger" @click="editor.keepLocal(tab.id)">用本地内容保存</AppButton>
    </div>
    <div v-if="compare && tab.conflict" class="document-comparison">
      <AppDiffView
        :original="tab.conflict.content"
        :modified="editor.getBuffer(tab.id)!.content"
        original-label="已保存版本"
        modified-label="本地输入"
      />
    </div>
    <AttributesPanel v-if="tab.attributes" :tab="tab" />
    <StoryPanel
      ref="story"
      v-if="tab.attributes"
      :work-id="tab.workId"
      :resource-id="tab.id"
      :changed-sources="check.changedIds"
      @review="sessionId => review.reveal({ sessionId, entryId: tab.id })"
    />
    <AppContextMenu :items="menu" @prepare="prepareMenu" @select="selectAction">
      <div class="document-codemirror-host">
        <!-- as-child 会处理触发节点的 ref；编辑器挂载点由本组件单独持有。 -->
        <div ref="host" class="document-editor-mount" />
      </div>
    </AppContextMenu>
    <IllustrationPicker v-model:open="illustrations.pickerOpen.value" @select="illustrations.pick" />
    <AppAlertDialog
      v-model:open="illustrations.convertOpen.value"
      title="转为 Markdown 并插入插图？"
      description="TXT 文稿不能显示插图。转为 Markdown 后，正文中的 #、* 等符号会按 Markdown 格式显示。"
      confirm-label="转为 Markdown 并插入"
      @confirm="illustrations.confirmConvert"
    />
    <FilePreview v-model:entry="illustrations.previewEntry.value" :work-id="tab.workId" />
  </section>
</template>

<style scoped>
.document-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.document-codemirror-host {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.document-editor-mount {
  height: 100%;
}
.document-message {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  font-size: var(--ui-caption-size);
  border-bottom: 1px solid var(--border-subtle);
}
.document-message.is-error {
  color: var(--destructive);
}
.document-comparison {
  display: flex;
  height: 35%;
  min-height: 100px;
  border-bottom: 1px solid var(--border-subtle);
}
</style>

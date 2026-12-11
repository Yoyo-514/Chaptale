<script setup lang="ts">
import { SplitterGroup, SplitterPanel, SplitterResizeHandle } from 'reka-ui';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { ChatEntryReference } from '@chaptale/agent-host/protocol';
import { isImageFile, type Entry } from '@chaptale/creation/contracts';

import { AppButton } from '@/components/AppButton';
import { ImageGenerationPanel, SessionPanel, useAgentStore, useImageGenerationStore } from '@/features/agent';
import {
  FilePreview,
  runFileAction,
  setFilePreviewHandlers,
  useCreationStore,
  WorksLibrary
} from '@/features/creation';
import { EditorGroup, useEditorContext, useEditorStore, useReviewStore } from '@/features/editor';
import { CreationDialogs, CreationExplorer, FileExchangeDialog } from '@/features/explorer';
import { useNotificationStore } from '@/features/notifications';
import { WorkSearchPanel } from '@/features/search';
import { useWorkbenchStore } from '@/features/workbench';
import { hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

const creation = useCreationStore();
const navigation = useWorkbenchStore();
const agent = useAgentStore();
const images = useImageGenerationStore();
const editor = useEditorStore();
const review = useReviewStore();
const previewEntry = ref<Entry | null>(null);

function hasPendingReviewDocument(entryId: string, sessionId: string | null): boolean {
  if (!sessionId) return false;
  return (review.summaries[sessionId] ?? []).some(
    item => 'targetId' in item && item.targetId === entryId && item.kind === 'document' && !item.deleted
  );
}

// 对话、编辑器与目录的能力在布局层装配，保持 feature 之间单向依赖。
agent.setEditorContextSource(useEditorContext());
agent.setEntryOpener({
  canOpen(reference: ChatEntryReference, sessionId: string | null): boolean {
    if (!creation.workId || creation.workId !== reference.workId) return false;
    if (reference.kind === 'document' && hasPendingReviewDocument(reference.entryId, sessionId)) return true;
    return creation.entries.some(item => item.id === reference.entryId);
  },
  async open(reference: ChatEntryReference, sessionId: string | null): Promise<void> {
    if (!creation.workId || creation.workId !== reference.workId) return;
    if (reference.kind === 'document') {
      if (sessionId && hasPendingReviewDocument(reference.entryId, sessionId)) {
        await review.reveal({ sessionId, entryId: reference.entryId });
        return;
      }
      await editor.openDocument(reference.entryId);
      return;
    }
    const entry = creation.entries.find(item => item.id === reference.entryId);
    if (!entry) return;
    if (entry.kind === 'directory') {
      const view = creation.view;
      if (view) {
        const byId = new Map(creation.entries.map(item => [item.id, item]));
        const expand = new Set(view[entry.section].expandedIds);
        let cursor: Entry | undefined = entry;
        while (cursor) {
          if (cursor.kind === 'directory') expand.add(cursor.id);
          cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
        }
        view.section = entry.section;
        view[entry.section].expandedIds = [...expand];
        view[entry.section].selectedId = entry.id;
        void creation.persistState();
      }
      navigation.sidebarView = 'explorer';
      navigation.sidebarOpen = true;
      navigation.focusMode = false;
      return;
    }
    if (entry.kind === 'file') {
      if (isImageFile(entry)) {
        previewEntry.value = entry;
        return;
      }
      try {
        await runFileAction(creation.workId, entry, 'open');
      } catch (cause) {
        agent.error = toErrorMessage(cause);
      }
    }
  }
});
editor.setChat(agent);
setFilePreviewHandlers({
  onRegenerate(meta) {
    images.requestPrefillFromGeneration(meta);
    navigation.openImages();
  },
  onOpenSession(sessionId) {
    navigation.showAgent();
    void agent.openSessionById(sessionId).then(found => {
      if (!found) {
        useNotificationStore().info('未找到来源会话', '该图片对应的会话可能已被删除或不在当前数据目录中。');
      }
    });
  }
});
const sidebar = ref<InstanceType<typeof SplitterPanel>>();
const auxiliary = ref<InstanceType<typeof SplitterPanel>>();
const showSidebar = computed(
  () => Boolean(creation.workId) && !creation.libraryOpen && navigation.sidebarOpen && !navigation.focusMode
);
const showAuxiliary = computed(() => !creation.libraryOpen && navigation.auxiliaryOpen && !navigation.focusMode);
function syncPanels() {
  if (showSidebar.value) sidebar.value?.expand();
  else sidebar.value?.collapse();
  if (showAuxiliary.value) auxiliary.value?.expand();
  else auxiliary.value?.collapse();
}
watch([showSidebar, showAuxiliary], syncPanels, { flush: 'post' });
function keydown(event: KeyboardEvent) {
  if (
    !creation.libraryOpen &&
    creation.workId &&
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    !event.altKey &&
    ['f', 'h'].includes(event.key.toLowerCase())
  ) {
    event.preventDefault();
    navigation.openSearch(event.key.toLowerCase() === 'h');
  }
  if (event.key === 'Escape') navigation.focusMode = false;
}
onMounted(() => {
  void nextTick(syncPanels);
  window.addEventListener('keydown', keydown);
  if (hasDesktopApi()) void creation.connect();
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', keydown);
  agent.setEditorContextSource(undefined);
  agent.setEntryOpener(undefined);
  editor.setChat(undefined);
  setFilePreviewHandlers(undefined);
});
</script>

<template>
  <div class="workbench-shell">
    <div v-if="(creation.error || creation.stateError) && !creation.libraryOpen" class="workbench-error" role="alert">
      {{ creation.error || creation.stateError
      }}<AppButton size="xs" @click="creation.error ? creation.connect() : creation.persistState()">重试</AppButton>
    </div>
    <WorksLibrary v-show="creation.libraryOpen" />
    <SplitterGroup
      id="creative-workbench"
      direction="horizontal"
      class="workbench-layout"
      v-show="!creation.libraryOpen"
    >
      <SplitterPanel
        ref="sidebar"
        :order="1"
        :default-size="22"
        :min-size="16"
        :max-size="35"
        :collapsed-size="0"
        collapsible
        class="workbench-panel"
        :inert="!showSidebar"
      >
        <CreationExplorer v-if="creation.workId" v-show="showSidebar && navigation.sidebarView === 'explorer'" />
        <WorkSearchPanel
          v-if="creation.workId && navigation.searchFocus"
          v-show="showSidebar && navigation.sidebarView === 'search'"
          :visible="showSidebar && navigation.sidebarView === 'search'"
          :key="creation.workId"
          :work-id="creation.workId"
        />
        <ImageGenerationPanel
          v-if="creation.workId"
          v-show="showSidebar && navigation.sidebarView === 'images'"
          :visible="showSidebar && navigation.sidebarView === 'images'"
          :work-id="creation.workId"
        />
      </SplitterPanel>
      <SplitterResizeHandle v-show="showSidebar" class="workbench-resize-handle" aria-label="调整作品导航宽度" />
      <SplitterPanel :order="2" :default-size="48" :min-size="35" class="workbench-panel">
        <main class="workbench-editor" aria-label="主要工作区"><EditorGroup /></main>
      </SplitterPanel>
      <SplitterResizeHandle v-show="showAuxiliary" class="workbench-resize-handle" aria-label="调整 Agent 侧栏宽度" />
      <SplitterPanel
        ref="auxiliary"
        :order="3"
        :default-size="30"
        :min-size="25"
        :max-size="50"
        :collapsed-size="0"
        collapsible
        class="workbench-panel"
        :inert="!showAuxiliary"
        ><aside v-show="showAuxiliary" class="workbench-agent-host" aria-label="Agent 侧栏">
          <SessionPanel :visible="showAuxiliary" /></aside
      ></SplitterPanel>
    </SplitterGroup>
  </div>
  <CreationDialogs /><FileExchangeDialog /><FilePreview v-model:entry="previewEntry" :work-id="creation.workId" />
</template>

<style scoped>
.workbench-shell {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.workbench-layout {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  background: var(--background);
}
.workbench-panel {
  min-width: 0;
  overflow: hidden;
}
.workbench-editor,
.workbench-agent-host {
  display: flex;
  flex: 1;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.workbench-resize-handle {
  position: relative;
  width: 1px;
  flex-shrink: 0;
  background: var(--border-subtle);
}
.workbench-resize-handle::after {
  content: '';
  position: absolute;
  inset: 0 -3px;
  z-index: 1;
}
.workbench-resize-handle:hover,
.workbench-resize-handle[data-state='drag'] {
  background: var(--ring);
}
.workbench-error {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  color: var(--destructive);
  font-size: var(--ui-caption-size);
}
</style>

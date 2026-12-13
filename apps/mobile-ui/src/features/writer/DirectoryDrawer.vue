<script setup lang="ts">
import { computed, ref } from 'vue';

import type { Entry } from '@chaptale/creation/contracts';

import { useWorksStore } from '@/features/works';
import { SideDrawer } from '@/shared';

import { useWriterStore } from './store.ts';
import { flattenEntries } from './tree.ts';

defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  openWorkSwitcher: [];
  openSettings: [];
  selectEntry: [entry: Entry];
}>();

const worksStore = useWorksStore();
const writer = useWriterStore();

const collapsed = ref<Set<string>>(new Set());
const showCreate = ref(false);
const newTitle = ref('');
const creating = ref(false);
const fileHint = ref('');

const treeItems = computed(() => flattenEntries(writer.entries, writer.section, collapsed.value));

function toggleFolder(id: string) {
  const next = new Set(collapsed.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsed.value = next;
}

function handleEntryTap(entry: Entry) {
  fileHint.value = '';
  if (entry.kind === 'directory') {
    toggleFolder(entry.id);
    return;
  }
  if (entry.kind === 'file') {
    fileHint.value = '手机端暂不支持直接预览本地附件';
    return;
  }
  emit('selectEntry', entry);
  emit('update:open', false);
}

function handleCreate() {
  const title = newTitle.value.trim();
  if (!title || creating.value) return;
  const section = writer.section;
  if (writer.dirty) emit('update:open', false);
  return writer.requestSwitch(() => create(title, section), '新建');
}

async function create(title: string, section: Entry['section']) {
  creating.value = true;
  try {
    const created = await writer.createDocument(title, section);
    if (created) {
      newTitle.value = '';
      showCreate.value = false;
      emit('update:open', false);
    }
  } catch (error) {
    writer.notice = error instanceof Error ? error.message : String(error);
  } finally {
    creating.value = false;
  }
}

function handleOpenSettings() {
  emit('update:open', false);
  emit('openSettings');
}

function handleOpenWorkSwitcher() {
  emit('update:open', false);
  emit('openWorkSwitcher');
}
</script>

<template>
  <SideDrawer :open="open" label="作品目录" @update:open="emit('update:open', $event)">
    <template #header>
      <div class="drawer-head-row">
        <button type="button" class="work-picker-btn" @click="handleOpenWorkSwitcher">
          <span class="i-mingcute-book-2-line size-5 picker-icon" aria-hidden="true" />
          <span class="picker-title">{{ worksStore.activeWork?.title ?? '选择作品' }}</span>
          <span class="i-mingcute-down-line size-4 picker-caret" aria-hidden="true" />
        </button>
        <button type="button" class="m-icon-btn" aria-label="关闭目录" @click="emit('update:open', false)">
          <span class="i-mingcute-close-line size-5" aria-hidden="true" />
        </button>
      </div>

      <div class="section-bar">
        <div class="section-tabs" role="tablist" aria-label="目录分区">
          <button
            type="button"
            role="tab"
            class="section-tab"
            :aria-selected="writer.section === 'manuscript'"
            :class="{ 'is-active': writer.section === 'manuscript' }"
            @click="writer.section = 'manuscript'"
          >
            正文
          </button>
          <button
            type="button"
            role="tab"
            class="section-tab"
            :aria-selected="writer.section === 'resource'"
            :class="{ 'is-active': writer.section === 'resource' }"
            @click="writer.section = 'resource'"
          >
            资料
          </button>
        </div>
        <button
          v-if="worksStore.activeWork"
          type="button"
          class="m-icon-btn add-btn"
          :aria-label="writer.section === 'manuscript' ? '新建章节' : '新建资料'"
          @click="showCreate = !showCreate"
        >
          <span class="i-mingcute-add-line size-5" aria-hidden="true" />
        </button>
      </div>

      <form v-if="showCreate && worksStore.activeWork" class="create-row" @submit.prevent="handleCreate">
        <input
          v-model="newTitle"
          type="text"
          class="m-input create-input"
          :placeholder="writer.section === 'manuscript' ? '输入章节名称' : '输入资料名称'"
          maxlength="80"
          :disabled="creating"
        />
        <button type="submit" class="m-chip-btn is-primary" :disabled="!newTitle.trim() || creating">新建</button>
      </form>
    </template>

    <p v-if="fileHint" class="file-hint">{{ fileHint }}</p>

    <div v-if="!worksStore.activeWork" class="drawer-empty">还没有选中的作品</div>
    <div v-else-if="treeItems.length === 0" class="drawer-empty">
      {{ writer.section === 'manuscript' ? '暂无章节，点击右上角 + 新建' : '暂无资料，点击右上角 + 新建' }}
    </div>
    <div v-else class="entry-list">
      <button
        v-for="{ entry, depth } in treeItems"
        :key="entry.id"
        type="button"
        class="entry-row"
        :class="{
          'is-active': writer.activeDocument?.id === entry.id,
          'is-dir': entry.kind === 'directory',
          'is-file': entry.kind === 'file'
        }"
        :style="{ paddingLeft: `${12 + depth * 16}px` }"
        @click="handleEntryTap(entry)"
      >
        <span
          v-if="entry.kind === 'directory'"
          :class="collapsed.has(entry.id) ? 'i-mingcute-right-line' : 'i-mingcute-down-line'"
          class="size-4 entry-icon"
          aria-hidden="true"
        />
        <span
          v-else-if="entry.kind === 'file'"
          class="i-mingcute-attachment-line size-4 entry-icon"
          aria-hidden="true"
        />
        <span v-else class="i-mingcute-document-line size-4 entry-icon" aria-hidden="true" />

        <span class="entry-title">{{ entry.title }}<span v-if="entry.missing">（文件缺失）</span></span>
        <span v-if="entry.kind === 'document'" class="entry-meta">{{ entry.wordCount }}</span>
        <span v-else-if="entry.kind === 'file'" class="entry-meta">附件</span>
      </button>
    </div>

    <template #footer>
      <button type="button" class="drawer-footer-btn" @click="handleOpenSettings">
        <span class="i-mingcute-settings-3-line size-5" aria-hidden="true" />
        <span>设置</span>
      </button>
    </template>
  </SideDrawer>
</template>

<style lang="scss" scoped>
.drawer-head-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.work-picker-btn {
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

.picker-icon,
.picker-caret {
  flex-shrink: 0;
  color: var(--muted-foreground);
}

.picker-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 600;
}

.section-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.section-tabs {
  display: grid;
  flex: 1;
  grid-template-columns: 1fr 1fr;
  padding: 3px;
  border-radius: 10px;
  background: var(--surface-muted);
}

.section-tab {
  min-height: 34px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;

  &.is-active {
    background: var(--surface-elevated);
    color: var(--foreground);
  }
}

.add-btn {
  min-width: 40px;
  min-height: 40px;
}

.create-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.create-input {
  min-height: 40px;
  font-size: 13px;
}

.file-hint {
  margin: 8px 12px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-muted);
  color: var(--muted-foreground);
  font-size: 12px;
}

.drawer-empty {
  padding: 28px 16px;
  color: var(--muted-foreground);
  font-size: 13px;
  text-align: center;
}

.entry-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
}

.entry-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  width: 100%;
  padding: 6px 12px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  text-align: left;
  cursor: pointer;

  &.is-active {
    background: var(--secondary);
    color: var(--secondary-foreground);
    font-weight: 500;
  }

  &.is-dir {
    color: var(--muted-foreground);
    font-weight: 500;
  }

  &.is-file {
    color: var(--muted-foreground);
    opacity: 0.72;
  }

  &:active {
    background: var(--surface-hover);
  }
}

.entry-icon {
  flex-shrink: 0;
  opacity: 0.8;
}

.entry-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
}

.entry-meta {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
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

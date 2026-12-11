<script setup lang="ts">
import type { MentionCandidate } from '../session/references';

defineProps<{
  items: readonly MentionCandidate[];
  activeIndex: number;
  query: string;
  selectedIds: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  select: [item: MentionCandidate];
  hover: [index: number];
}>();

function iconClass(item: MentionCandidate): string {
  if (item.reference.kind === 'directory') return 'i-mingcute-folder-line';
  if (item.reference.kind === 'file') return item.isImage ? 'i-mingcute-pic-line' : 'i-mingcute-attachment-line';
  return 'i-mingcute-file-line';
}

function metaLabel(item: MentionCandidate): string {
  const section = item.reference.section === 'resource' ? '资料' : '文稿';
  return item.parentPath ? `${section} · ${item.parentPath}` : section;
}
</script>

<template>
  <div class="agent-mention-menu" role="listbox" aria-label="引用作品条目">
    <template v-if="items.length">
      <button
        v-for="(item, index) in items"
        :key="item.reference.entryId"
        type="button"
        role="option"
        class="agent-mention-option"
        :class="{ 'is-active': index === activeIndex }"
        :aria-selected="index === activeIndex"
        @mouseenter="emit('hover', index)"
        @mousedown.prevent
        @click="emit('select', item)"
      >
        <span :class="iconClass(item)" class="agent-mention-option-icon size-4" aria-hidden="true" />
        <div class="agent-mention-option-body">
          <div class="agent-mention-option-head">
            <span class="agent-mention-option-title">{{ item.reference.title }}</span>
            <span v-if="selectedIds.has(item.reference.entryId)" class="agent-mention-option-tag">已引用</span>
          </div>
          <span class="agent-mention-option-path">{{ metaLabel(item) }}</span>
        </div>
      </button>
    </template>
    <div v-else class="agent-mention-empty">
      <span>{{ query ? `未找到匹配“${query}”的作品条目` : '当前作品暂无可引用条目' }}</span>
    </div>
  </div>
</template>

<style lang="scss">
.agent-mention-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  left: 0;
  z-index: var(--z-local-popover);
  display: flex;
  max-height: 16rem;
  flex-direction: column;
  gap: 2px;
  overflow: auto;
  padding: 4px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-overlay);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow: var(--shadow-float);
}
.agent-mention-option {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;
  transition:
    background-color 150ms ease-out,
    color 150ms ease-out;
}
.agent-mention-option:hover,
.agent-mention-option.is-active {
  background: var(--secondary);
  color: var(--secondary-foreground);
}
.agent-mention-option-icon {
  flex-shrink: 0;
  color: var(--muted-foreground);
}
.agent-mention-option-body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}
.agent-mention-option-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}
.agent-mention-option-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-size: var(--ui-font-size);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-mention-option-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control-sm);
  background: var(--surface);
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.4;
}
.agent-mention-option-path {
  overflow: hidden;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-mention-empty {
  padding: 8px 10px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
</style>

<script setup lang="ts">
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { computed, ref } from 'vue';

import type { WordCountMode } from '@chaptale/creation/text';

import { AppButton } from '@/components/AppButton';
import {
  formatWordCount,
  formatWordDelta,
  useEditorStore,
  WORD_COUNT_MODE_OPTIONS,
  type ActiveWordStats
} from '@/features/editor';

const props = defineProps<{ stats: ActiveWordStats }>();
const editor = useEditorStore();
const open = ref(false);

const triggerLabel = computed(() => {
  const { stats } = props;
  if (stats.selection) {
    return `已选 ${formatWordCount(stats.selection.count)} / ${formatWordCount(stats.count)} 字`;
  }
  if (stats.review && stats.review.delta !== 0) {
    return `${formatWordCount(stats.count)} 字 (${formatWordDelta(stats.review.delta)})`;
  }
  return `${formatWordCount(stats.count)} 字`;
});

const viewBadge = computed(() => {
  if (props.stats.kind === 'review') return '审阅';
  if (props.stats.kind === 'reading') return '阅读';
  return props.stats.format === 'markdown' ? 'Markdown' : 'TXT';
});

const currentModeOption = computed(
  () => WORD_COUNT_MODE_OPTIONS.find(option => option.value === editor.wordCountMode) ?? WORD_COUNT_MODE_OPTIONS[0]!
);

function setOpen(value: boolean) {
  if (value) editor.flushWordStats();
  open.value = value;
}

function selectMode(mode: WordCountMode) {
  if (mode === editor.wordCountMode) return;
  void editor.setWordCountMode(mode);
}
</script>

<template>
  <PopoverRoot :open="open" @update:open="setOpen">
    <PopoverTrigger as-child>
      <AppButton
        type="button"
        size="xs"
        variant="ghost"
        class="word-count-trigger"
        :selected="open"
        aria-label="字数统计详情"
      >
        <span>{{ triggerLabel }}</span>
      </AppButton>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent class="word-count-popover" side="top" align="end" :side-offset="6">
        <header class="word-count-header">
          <strong class="word-count-title" :title="stats.title">{{ stats.title }}</strong>
          <span class="word-count-badge">{{ viewBadge }}</span>
        </header>

        <dl class="word-count-rows">
          <div v-if="stats.selection" class="word-count-row is-emphasis">
            <dt>已选字数</dt>
            <dd>{{ formatWordCount(stats.selection.count) }} 字</dd>
          </div>

          <template v-if="stats.review">
            <div class="word-count-row">
              <dt>正式稿</dt>
              <dd>{{ stats.review.isNew ? '新建文稿' : `${formatWordCount(stats.review.currentCount)} 字` }}</dd>
            </div>
            <div class="word-count-row">
              <dt>较正式稿</dt>
              <dd
                :class="{
                  'is-positive': stats.review.delta > 0,
                  'is-negative': stats.review.delta < 0
                }"
              >
                <template v-if="stats.review.deleted"> 删除（{{ formatWordDelta(stats.review.delta) }} 字） </template>
                <template v-else-if="stats.review.delta === 0">无变化</template>
                <template v-else>{{ formatWordDelta(stats.review.delta) }} 字</template>
              </dd>
            </div>
          </template>

          <div class="word-count-row" :class="{ 'is-active': editor.wordCountMode === 'words' }">
            <dt>含标点按词</dt>
            <dd>{{ formatWordCount(stats.stats.words) }}</dd>
          </div>
          <div class="word-count-row" :class="{ 'is-active': editor.wordCountMode === 'characters' }">
            <dt>非空白全字符</dt>
            <dd>{{ formatWordCount(stats.stats.characters) }}</dd>
          </div>
          <template v-if="stats.exact">
            <div class="word-count-row">
              <dt>不含标点</dt>
              <dd>{{ formatWordCount(stats.stats.wordsWithoutPunctuation) }}</dd>
            </div>
            <div class="word-count-row">
              <dt>段落数</dt>
              <dd>{{ formatWordCount(stats.stats.paragraphs) }}</dd>
            </div>
          </template>
        </dl>

        <dl class="word-count-rows word-count-section">
          <div v-if="stats.folder" class="word-count-row">
            <dt :title="stats.folder.title">当前目录 · {{ stats.folder.title }}</dt>
            <dd>{{ formatWordCount(stats.folder.count) }} 字</dd>
          </div>
          <div class="word-count-row">
            <dt>全书文稿</dt>
            <dd>{{ formatWordCount(stats.work.manuscript) }} 字</dd>
          </div>
          <div v-if="stats.work.resourceDocs > 0" class="word-count-row">
            <dt>资料区</dt>
            <dd>{{ formatWordCount(stats.work.resource) }} 字</dd>
          </div>
        </dl>

        <div class="word-count-mode-section">
          <div class="word-count-mode-switch" role="radiogroup" aria-label="字数统计口径">
            <button
              v-for="option in WORD_COUNT_MODE_OPTIONS"
              :key="option.value"
              type="button"
              role="radio"
              class="word-count-mode-option"
              :aria-checked="editor.wordCountMode === option.value"
              @click="selectMode(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
          <p class="word-count-mode-hint">{{ currentModeOption.description }}</p>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style lang="scss">
.word-count-trigger {
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}

.word-count-popover {
  z-index: var(--z-popover);
  display: flex;
  width: 18rem;
  max-width: calc(100vw - 24px);
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--popover);
  color: var(--popover-foreground);
  box-shadow: var(--shadow-float);
  font-size: var(--ui-font-size);
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

.word-count-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.word-count-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--foreground);
}

.word-count-badge {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}

.word-count-rows {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
}

.word-count-section {
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.word-count-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  font-size: var(--ui-caption-size);
  color: var(--muted-foreground);

  dt {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  dd {
    flex-shrink: 0;
    margin: 0;
    color: var(--foreground);
  }
}

.word-count-row.is-active {
  dt {
    color: var(--foreground);
    font-weight: 500;
  }

  dd {
    font-weight: 600;
  }
}

.word-count-row.is-emphasis {
  padding-bottom: 4px;
  margin-bottom: 2px;
  border-bottom: 1px dashed var(--border-subtle);

  dt {
    color: var(--foreground);
    font-weight: 500;
  }

  dd {
    color: var(--primary);
    font-weight: 600;
  }
}

.word-count-row dd.is-positive {
  color: var(--success);
}

.word-count-row dd.is-negative {
  color: var(--destructive);
}

.word-count-mode-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.word-count-mode-switch {
  display: flex;
  gap: 4px;
  padding: 2px;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
}

.word-count-mode-option {
  flex: 1;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--radius-control-sm);
  background: transparent;
  color: var(--muted-foreground);
  font: inherit;
  font-size: var(--ui-caption-size);
  cursor: pointer;
  transition:
    background-color var(--motion-duration) ease-out,
    color var(--motion-duration) ease-out;
}

.word-count-mode-option:hover {
  color: var(--foreground);
}

.word-count-mode-option[aria-checked='true'] {
  background: var(--accent);
  color: var(--accent-foreground);
  font-weight: 500;
}

.word-count-mode-option:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}

.word-count-mode-hint {
  margin: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.45;
}

@media (prefers-reduced-motion: reduce) {
  .word-count-mode-option {
    transition: none;
  }
}
</style>

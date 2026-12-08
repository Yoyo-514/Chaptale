<script setup lang="ts">
import { computed } from 'vue';

import type { ChatMessage, ToolCallView } from '@chaptale/agent-host/protocol';

import { renderSafeMarkdown } from '@/shared';

const props = defineProps<{
  message: ChatMessage;
  streaming: boolean;
}>();

const renderedHtml = computed(() => (props.message.text ? renderSafeMarkdown(props.message.text) : ''));

const showPendingPlaceholder = computed(
  () =>
    props.message.role === 'assistant' &&
    props.streaming &&
    !props.message.text &&
    !props.message.thinking &&
    props.message.tools.length === 0 &&
    !props.message.error &&
    !props.message.aborted
);

function formatToolLabel(tool: ToolCallView): string {
  if (tool.info?.skillName) return `加载技能《${tool.info.skillName}》`;
  if (tool.info?.title) return `${tool.name} · ${tool.info.title}`;
  if (tool.info?.description) return `${tool.name} · ${tool.info.description}`;
  return tool.name;
}
</script>

<template>
  <article v-if="message.role === 'user'" class="msg-row is-user">
    <div class="user-bubble">
      <blockquote v-if="message.editorContext?.selection" class="selection-quote">
        {{ message.editorContext.selection }}
      </blockquote>
      <div class="user-text">{{ message.text }}</div>
    </div>
  </article>

  <article v-else-if="message.role === 'compactionSummary'" class="msg-system">
    <span class="i-mingcute-minimize-line size-4" aria-hidden="true" />
    <span>已压缩较早的对话记录</span>
  </article>

  <article v-else-if="message.role === 'reviewResults'" class="msg-system is-review">
    <div class="review-summary-title">审阅处理结果</div>
    <ul v-if="message.outcomes?.length" class="review-outcomes">
      <li v-for="item in message.outcomes" :key="item.id">{{ item.text }}</li>
    </ul>
    <div v-else>{{ message.text }}</div>
  </article>

  <article
    v-else-if="message.role === 'assistant'"
    class="msg-row is-assistant"
    :class="{ 'is-compacted': message.compacted }"
  >
    <details v-if="message.thinking" class="thinking-box">
      <summary class="thinking-summary">思考过程</summary>
      <div class="thinking-body">{{ message.thinking }}</div>
    </details>

    <div v-if="message.tools.length > 0" class="tool-list">
      <div v-for="tool in message.tools" :key="tool.id" class="tool-pill">
        <span class="i-mingcute-tool-line size-3.5" aria-hidden="true" />
        <span class="tool-name">{{ formatToolLabel(tool) }}</span>
        <span v-if="tool.nestedTools?.length" class="tool-sub">{{ tool.nestedTools.length }} 步</span>
      </div>
    </div>

    <div v-if="renderedHtml" class="md-body" v-html="renderedHtml" />
    <div v-else-if="showPendingPlaceholder" class="streaming-hint">正在生成回复…</div>

    <div v-if="message.aborted" class="aborted-hint">已停止生成</div>
    <div v-if="message.error" class="error-box">
      {{ message.errorMessage || '生成回复时出现错误' }}
    </div>
  </article>
</template>

<style lang="scss" scoped>
.msg-row {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 8px;

  &.is-user {
    align-items: flex-end;
  }

  &.is-assistant {
    align-items: stretch;
  }

  &.is-compacted {
    opacity: 0.65;
  }
}

.user-bubble {
  max-width: 86%;
  padding: 10px 14px;
  border-radius: 16px 16px 4px 16px;
  background: var(--secondary);
  color: var(--secondary-foreground);
  font-size: 15px;
  line-height: 1.6;
  word-break: break-word;
}

.selection-quote {
  margin: 0 0 6px;
  padding: 6px 8px;
  border-radius: 8px;
  background: rgb(0 0 0 / 0.06);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
}

.user-text {
  white-space: pre-wrap;
}

.msg-system {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--surface-muted);
  color: var(--muted-foreground);
  font-size: 12px;

  &.is-review {
    flex-direction: column;
    align-items: flex-start;
    text-align: left;
  }
}

.review-summary-title {
  color: var(--foreground);
  font-weight: 600;
}

.review-outcomes {
  margin: 0;
  padding-left: 16px;
  line-height: 1.6;
}

.thinking-box {
  padding: 8px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background: var(--surface);
  color: var(--muted-foreground);
  font-size: 13px;
}

.thinking-summary {
  cursor: pointer;
  font-weight: 500;
}

.thinking-body {
  margin-top: 6px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.tool-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tool-pill {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface);
  color: var(--muted-foreground);
  font-size: 12px;
}

.tool-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tool-sub {
  flex-shrink: 0;
  opacity: 0.75;
}

.md-body {
  font-size: var(--editor-font-size);
  line-height: 1.7;
  word-break: break-word;

  :deep(p) {
    margin: 0 0 10px;

    &:last-child {
      margin-bottom: 0;
    }
  }

  :deep(ul),
  :deep(ol) {
    margin: 0 0 10px;
    padding-left: 20px;
  }

  :deep(pre) {
    margin: 8px 0;
    padding: 10px 12px;
    overflow-x: auto;
    border-radius: 10px;
    background: var(--surface-muted);
    font-size: 13px;
    line-height: 1.5;
  }

  :deep(code) {
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--surface-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.9em;
  }

  :deep(pre code) {
    padding: 0;
    background: transparent;
  }

  :deep(blockquote) {
    margin: 8px 0;
    padding: 6px 12px;
    border-left: 1px solid var(--border-strong);
    color: var(--muted-foreground);
  }

  :deep(a) {
    color: var(--primary-solid);
    text-decoration: underline;
  }
}

.streaming-hint {
  color: var(--muted-foreground);
  font-size: 13px;
}

.aborted-hint {
  color: var(--muted-foreground);
  font-size: 12px;
}

.error-box {
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--destructive-background);
  color: var(--destructive-background-foreground);
  font-size: 13px;
  line-height: 1.5;
  word-break: break-word;
}
</style>

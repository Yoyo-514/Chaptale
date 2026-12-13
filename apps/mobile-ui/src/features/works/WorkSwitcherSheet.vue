<script setup lang="ts">
import { ref } from 'vue';

import type { Work } from '@chaptale/creation/contracts';

import { BottomSheet } from '@/shared';

import { useWorksStore } from './store.ts';

withDefaults(
  defineProps<{
    open: boolean;
    selectedWorkId: string | null;
    allowIndependent?: boolean;
  }>(),
  {
    allowIndependent: false
  }
);

const emit = defineEmits<{
  'update:open': [value: boolean];
  select: [workId: string | null];
  create: [run: () => Promise<void>];
}>();

const worksStore = useWorksStore();

const creating = ref(false);
const newTitle = ref('');
const newKind = ref<Work['kind']>('novel');
const errorText = ref('');

function choose(workId: string | null) {
  emit('select', workId);
  emit('update:open', false);
}

function handleFocus(event: FocusEvent) {
  const target = event.target as HTMLElement | null;
  target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function handleCreate() {
  const title = newTitle.value.trim();
  if (!title || creating.value) return;
  const kind = newKind.value;
  emit('update:open', false);
  emit('create', () => create(title, kind));
}

async function create(title: string, kind: Work['kind']) {
  creating.value = true;
  errorText.value = '';
  try {
    const created = await worksStore.createWork(title, kind);
    if (!created) {
      errorText.value = worksStore.notice || '创建作品失败';
      return;
    }
    newTitle.value = '';
    choose(created.id);
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    creating.value = false;
    if (errorText.value) emit('update:open', true);
  }
}
</script>

<template>
  <BottomSheet :open="open" title="切换作品" tall @update:open="emit('update:open', $event)">
    <div class="work-list">
      <button
        v-if="allowIndependent"
        type="button"
        class="work-item"
        :class="{ 'is-active': selectedWorkId === null }"
        @click="choose(null)"
      >
        <span class="i-mingcute-chat-3-line size-5 work-icon" aria-hidden="true" />
        <div class="work-meta">
          <div class="work-title">独立会话</div>
          <div class="work-sub">不关联作品，仅普通对话</div>
        </div>
        <span v-if="selectedWorkId === null" class="i-mingcute-check-line size-5 check-icon" aria-hidden="true" />
      </button>

      <button
        v-for="work in worksStore.works"
        :key="work.id"
        type="button"
        class="work-item"
        :class="{ 'is-active': selectedWorkId === work.id }"
        @click="choose(work.id)"
      >
        <span
          :class="work.kind === 'script' ? 'i-mingcute-movie-line' : 'i-mingcute-book-2-line'"
          class="size-5 work-icon"
          aria-hidden="true"
        />
        <div class="work-meta">
          <div class="work-title">{{ work.title }}</div>
          <div class="work-sub">{{ work.kind === 'script' ? '剧本' : '小说' }}</div>
        </div>
        <span v-if="selectedWorkId === work.id" class="i-mingcute-check-line size-5 check-icon" aria-hidden="true" />
      </button>

      <p v-if="worksStore.works.length === 0 && !allowIndependent" class="empty-tip">
        还没有作品，在下方输入名称即可创建。
      </p>
    </div>

    <div class="create-box m-card">
      <div class="create-header">
        <span class="create-label">新建作品</span>
        <div class="kind-tabs" role="radiogroup" aria-label="作品类型">
          <button
            type="button"
            class="kind-pill"
            :class="{ 'is-active': newKind === 'novel' }"
            @click="newKind = 'novel'"
          >
            小说
          </button>
          <button
            type="button"
            class="kind-pill"
            :class="{ 'is-active': newKind === 'script' }"
            @click="newKind = 'script'"
          >
            剧本
          </button>
        </div>
      </div>

      <form class="create-form" @submit.prevent="handleCreate">
        <input
          v-model="newTitle"
          type="text"
          class="m-input"
          placeholder="输入作品名称"
          maxlength="80"
          :disabled="creating"
          @focus="handleFocus"
        />
        <button type="submit" class="m-primary-btn" :disabled="!newTitle.trim() || creating">
          {{ creating ? '创建中' : '创建' }}
        </button>
      </form>
      <p v-if="errorText" class="error-text">{{ errorText }}</p>
    </div>
  </BottomSheet>
</template>

<style lang="scss" scoped>
.work-list {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
}

.work-item {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  width: 100%;
  padding: 8px 12px;
  border: 1px solid transparent;
  border-radius: 12px;
  background: transparent;
  text-align: left;
  cursor: pointer;

  &.is-active {
    background: var(--secondary);
    color: var(--secondary-foreground);
  }

  &:active {
    background: var(--surface-hover);
  }
}

.work-icon {
  flex-shrink: 0;
  color: var(--muted-foreground);

  .is-active & {
    color: var(--secondary-foreground);
  }
}

.work-meta {
  min-width: 0;
  flex: 1;
}

.work-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 500;
}

.work-sub {
  color: var(--muted-foreground);
  font-size: 12px;

  .is-active & {
    color: var(--secondary-foreground);
    opacity: 0.85;
  }
}

.check-icon {
  flex-shrink: 0;
  color: var(--primary-solid);
}

.empty-tip {
  margin: 8px 4px 12px;
  color: var(--muted-foreground);
  font-size: 13px;
  text-align: center;
}

.create-box {
  margin-top: 12px;
  padding: 12px;
  gap: 10px;
}

.create-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.create-label {
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
}

.kind-tabs {
  display: inline-flex;
  padding: 2px;
  border-radius: 999px;
  background: var(--surface-muted);
}

.kind-pill {
  min-height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;

  &.is-active {
    background: var(--surface-elevated);
    color: var(--foreground);
  }
}

.create-form {
  display: flex;
  align-items: center;
  gap: 8px;
}

.error-text {
  margin: 0;
  color: var(--destructive);
  font-size: 12px;
}
</style>

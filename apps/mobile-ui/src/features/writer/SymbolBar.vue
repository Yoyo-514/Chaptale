<script setup lang="ts">
import { hideKeyboard } from '@/platform';

export interface QuickSymbol {
  label: string;
  text: string;
  cursorOffset: number;
}

const SYMBOLS: QuickSymbol[] = [
  { label: '「」', text: '「」', cursorOffset: 1 },
  { label: '“”', text: '“”', cursorOffset: 1 },
  { label: '……', text: '……', cursorOffset: 2 },
  { label: '——', text: '——', cursorOffset: 2 },
  { label: '，', text: '，', cursorOffset: 1 },
  { label: '。', text: '。', cursorOffset: 1 },
  { label: '？', text: '？', cursorOffset: 1 },
  { label: '！', text: '！', cursorOffset: 1 }
];

const emit = defineEmits<{
  insert: [symbol: QuickSymbol];
}>();

function handleHideKeyboard() {
  void hideKeyboard();
}
</script>

<template>
  <div class="symbol-bar" role="toolbar" aria-label="快捷标点">
    <div class="symbol-scroll">
      <button
        v-for="item in SYMBOLS"
        :key="item.label"
        type="button"
        class="symbol-btn"
        @mousedown.prevent
        @click="emit('insert', item)"
      >
        {{ item.label }}
      </button>
    </div>
    <button type="button" class="symbol-hide-btn" aria-label="收起键盘" @mousedown.prevent @click="handleHideKeyboard">
      <span class="i-mingcute-down-line size-5" aria-hidden="true" />
    </button>
  </div>
</template>

<style lang="scss" scoped>
.symbol-bar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 4px;
  height: 44px;
  padding: 0 6px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface);
}

.symbol-scroll {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.symbol-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  min-width: 40px;
  height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: var(--surface-muted);
  color: var(--foreground);
  font-size: 14px;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}

.symbol-hide-btn {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 36px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}
</style>

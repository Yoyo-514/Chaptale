<script setup lang="ts">
import { useBackHandler } from '@/platform';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    tall?: boolean;
    dismissible?: boolean;
  }>(),
  {
    tall: false,
    dismissible: true
  }
);

const emit = defineEmits<{
  'update:open': [value: boolean];
}>();

function close() {
  if (!props.dismissible) return;
  emit('update:open', false);
}

useBackHandler(
  () => props.open && props.dismissible,
  () => emit('update:open', false)
);
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="sheet-backdrop" @click.self="close">
      <div class="sheet-panel" :class="{ 'is-tall': tall }" role="dialog" aria-modal="true" :aria-label="title">
        <div class="sheet-header">
          <h2 class="sheet-title">{{ title }}</h2>
          <button v-if="dismissible" type="button" class="m-icon-btn" aria-label="关闭" @click="close">
            <span class="i-mingcute-close-line size-5" aria-hidden="true" />
          </button>
        </div>
        <div class="sheet-body">
          <slot />
        </div>
        <div v-if="$slots.footer" class="sheet-footer">
          <slot name="footer" />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style lang="scss" scoped>
.sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: flex-end;
  background: var(--overlay-scrim);
}

.sheet-panel {
  display: flex;
  width: 100%;
  max-height: 82%;
  flex-direction: column;
  border-radius: 18px 18px 0 0;
  background: var(--surface-elevated);
  box-shadow: var(--shadow-sheet);
  padding-bottom: max(12px, env(safe-area-inset-bottom));

  &.is-tall {
    max-height: 78%;
  }
}

:global(:root[data-keyboard-open='true']) .sheet-panel {
  padding-bottom: 10px;
}

.sheet-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 52px;
  padding: 4px 6px 4px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.sheet-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.sheet-body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
  padding: 10px 12px;
}

.sheet-footer {
  flex-shrink: 0;
  padding: 8px 12px 4px;
  border-top: 1px solid var(--border-subtle);
}
</style>

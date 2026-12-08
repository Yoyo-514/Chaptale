<script setup lang="ts">
import { useBackHandler } from '@/platform';

const props = defineProps<{
  open: boolean;
  label: string;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
}>();

function close() {
  emit('update:open', false);
}

useBackHandler(
  () => props.open,
  () => emit('update:open', false)
);
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="drawer-backdrop" @click.self="close">
      <aside class="drawer-panel" role="dialog" aria-modal="true" :aria-label="label">
        <div v-if="$slots.header" class="drawer-header">
          <slot name="header" />
        </div>
        <div class="drawer-body">
          <slot />
        </div>
        <div v-if="$slots.footer" class="drawer-footer">
          <slot name="footer" />
        </div>
      </aside>
    </div>
  </Teleport>
</template>

<style lang="scss" scoped>
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  background: var(--overlay-scrim);
}

.drawer-panel {
  display: flex;
  height: 100%;
  width: min(84vw, 328px);
  flex-direction: column;
  background: var(--surface);
  box-shadow: var(--shadow-drawer);
  padding-top: max(8px, env(safe-area-inset-top));
  padding-bottom: max(10px, env(safe-area-inset-bottom));
}

:global(:root[data-keyboard-open='true']) .drawer-panel {
  padding-bottom: 8px;
}

.drawer-header {
  flex-shrink: 0;
  padding: 4px 10px 8px;
  border-bottom: 1px solid var(--border-subtle);
}

.drawer-body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
}

.drawer-footer {
  flex-shrink: 0;
  padding: 8px 10px 2px;
  border-top: 1px solid var(--border-subtle);
}
</style>

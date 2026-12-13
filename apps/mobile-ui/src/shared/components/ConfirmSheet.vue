<script setup lang="ts">
import BottomSheet from './BottomSheet.vue';

withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    secondaryLabel?: string;
    danger?: boolean;
  }>(),
  {
    confirmLabel: '确认',
    cancelLabel: '取消',
    secondaryLabel: undefined,
    danger: false
  }
);

const emit = defineEmits<{
  'update:open': [value: boolean];
  confirm: [];
  secondary: [];
  cancel: [];
}>();

function handleCancel() {
  emit('update:open', false);
  emit('cancel');
}

function handleConfirm() {
  emit('update:open', false);
  emit('confirm');
}

function handleSecondary() {
  emit('update:open', false);
  emit('secondary');
}
</script>

<template>
  <BottomSheet :open="open" :title="title" @update:open="handleCancel">
    <p class="confirm-message">{{ message }}</p>
    <div class="confirm-actions" :class="{ 'is-stacked': Boolean(secondaryLabel) }">
      <button v-if="secondaryLabel" type="button" class="m-secondary-btn" @click="handleSecondary">
        {{ secondaryLabel }}
      </button>
      <button type="button" class="m-secondary-btn" @click="handleCancel">
        {{ cancelLabel }}
      </button>
      <button type="button" :class="danger ? 'm-danger-btn' : 'm-primary-btn'" @click="handleConfirm">
        {{ confirmLabel }}
      </button>
    </div>
  </BottomSheet>
</template>

<style lang="scss" scoped>
.confirm-message {
  margin: 4px 4px 16px;
  color: var(--muted-foreground);
  font-size: 14px;
  line-height: 1.6;
}

.confirm-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;

  &.is-stacked {
    display: flex;
    flex-direction: column-reverse;
  }
}
</style>

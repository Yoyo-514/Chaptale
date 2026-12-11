<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { SaveGeneratedImageInput } from '@chaptale/agent-host/protocol';
import type { Entry } from '@chaptale/creation/contracts';

import { AppButton } from '@/components/AppButton';
import { AppDialog } from '@/components/AppDialog';
import { AppForm } from '@/components/AppForm';
import { AppInput } from '@/components/AppInput';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { useCreationStore } from '@/features/creation';
import { toErrorMessage } from '@/utils/desktop-api';

import { extensionForImageMime } from './constants';
import { useImageGenerationStore } from './store';

export interface SaveGeneratedImageTarget {
  workId: string;
  defaultFileName: string;
  mimeType: string;
  source: SaveGeneratedImageInput['source'];
}

const props = defineProps<{
  open: boolean;
  target: SaveGeneratedImageTarget | null;
}>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  saved: [entry: Entry];
}>();

const creation = useCreationStore();
const images = useImageGenerationStore();

const ROOT_PARENT = '__root__';
const parentValue = ref(ROOT_PARENT);
const fileName = ref('');
const title = ref('');
const submitting = ref(false);
const error = ref('');

interface DirectoryOption {
  id: string;
  label: string;
}

const workTitle = computed(() => {
  const workId = props.target?.workId;
  if (!workId) return '';
  return creation.works.find(item => item.id === workId)?.title ?? '当前作品';
});

/** 当前作品已加载且匹配时，按资料区树顺序列出所有文件夹，方便作者选择归档目录。 */
const directoryOptions = computed<DirectoryOption[]>(() => {
  if (!props.target || creation.workId !== props.target.workId) return [];
  const dirs = creation.entries.filter(item => item.section === 'resource' && item.kind === 'directory');
  const byParent = new Map<string | null, Entry[]>();
  for (const dir of dirs) {
    const key = dir.parentId ?? null;
    const list = byParent.get(key) ?? [];
    list.push(dir);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.position - b.position);
  const options: DirectoryOption[] = [];
  const walk = (parentId: string | null, prefix: string) => {
    for (const dir of byParent.get(parentId) ?? []) {
      const label = prefix ? `${prefix} / ${dir.title}` : dir.title;
      options.push({ id: dir.id, label });
      walk(dir.id, label);
    }
  };
  walk(null, '');
  return options;
});

function ensureExtension(rawName: string, mimeType: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '';
  if (/\.[a-z0-9]{2,5}$/i.test(trimmed)) return trimmed;
  return `${trimmed}${extensionForImageMime(mimeType)}`;
}

watch(
  () => [props.open, props.target] as const,
  ([isOpen, target]) => {
    if (!isOpen || !target) return;
    parentValue.value = ROOT_PARENT;
    fileName.value = target.defaultFileName;
    title.value = '';
    error.value = '';
  },
  { immediate: true }
);

async function submit() {
  const target = props.target;
  if (!target || submitting.value) return;
  const resolvedName = ensureExtension(fileName.value, target.mimeType);
  if (!resolvedName) {
    error.value = '请输入文件名';
    return;
  }
  submitting.value = true;
  error.value = '';
  try {
    const entry = await images.saveToResources({
      workId: target.workId,
      parentId: parentValue.value === ROOT_PARENT ? null : parentValue.value,
      fileName: resolvedName,
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
      source: target.source
    });
    emit('saved', entry);
    emit('update:open', false);
  } catch (cause) {
    error.value = toErrorMessage(cause);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <AppDialog
    :open="props.open"
    title="保存到作品资料树"
    :description="workTitle ? `将图片归档到《${workTitle}》的资料区，并保留完整生图溯源。` : undefined"
    content-size="sm"
    @update:open="emit('update:open', $event)"
  >
    <AppForm class="agent-form save-generated-dialog-form" :disabled="submitting" @submit="submit">
      <label v-if="directoryOptions.length > 0">
        目标资料目录
        <AppSelect v-model="parentValue" aria-label="目标资料目录">
          <AppSelectItem :value="ROOT_PARENT">资料根目录</AppSelectItem>
          <AppSelectItem v-for="dir in directoryOptions" :key="dir.id" :value="dir.id">
            {{ dir.label }}
          </AppSelectItem>
        </AppSelect>
      </label>
      <label>
        文件名
        <AppInput v-model="fileName" autofocus required autocomplete="off" placeholder="例如 character-portrait.png" />
      </label>
      <p class="agent-field-help">未填写后缀时将自动补全图片扩展名。</p>
      <label>
        资料标题（可选）
        <AppInput v-model="title" autocomplete="off" placeholder="留空时默认使用文件名" />
      </label>
      <p v-if="error" role="alert" class="agent-error">{{ error }}</p>
      <div class="save-generated-dialog-actions">
        <AppButton type="button" variant="ghost" :disabled="submitting" @click="emit('update:open', false)">
          取消
        </AppButton>
        <AppButton type="submit" variant="primary" :disabled="submitting">
          {{ submitting ? '正在保存…' : '保存到资料树' }}
        </AppButton>
      </div>
    </AppForm>
  </AppDialog>
</template>

<style scoped lang="scss">
.save-generated-dialog-form {
  padding-top: 12px;
}

.save-generated-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}
</style>

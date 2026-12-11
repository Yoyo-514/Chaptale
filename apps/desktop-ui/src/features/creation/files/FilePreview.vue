<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, ref, watch } from 'vue';

import type { Entry, ImageGenerationMetadata, ImageReferenceSummary } from '@chaptale/creation/contracts';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppImageLightbox, type AppImagePreviewItem } from '@/components/AppImagePreview';
import { hasDesktopApi } from '@/utils/desktop-api';

import { requestCreation } from '../request';
import { readFileBlob } from './files';
import { filePreviewHandlers } from './preview-bridge';

/** 应用内图片预览；entry 为 null 时关闭。附带查询归档图片的生成溯源信息。 */
const props = defineProps<{
  workId: string | null;
  trashed?: boolean;
}>();
const entry = defineModel<Entry | null>('entry', { required: true });

const emit = defineEmits<{
  regenerate: [metadata: ImageGenerationMetadata];
  openSession: [sessionId: string];
}>();

const instance = getCurrentInstance();
const metadata = ref<ImageGenerationMetadata | null>(null);
const copiedPrompt = ref(false);
let loadSequence = 0;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const providerLabels: Record<string, string> = {
  'openai-images': 'OpenAI Images',
  'google-gemini-images': 'Gemini Images',
  'openrouter-chat-images': 'OpenRouter Chat',
  'openrouter-images': 'OpenRouter Images',
  'sd-webui': 'SD WebUI',
  comfyui: 'ComfyUI'
};

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

const items = computed<AppImagePreviewItem[]>(() =>
  entry.value && props.workId
    ? [
        {
          id: entry.value.id,
          alt: entry.value.title,
          thumbnailSrc: '',
          loadOriginal: () => readFileBlob(props.workId!, entry.value!, Boolean(props.trashed))
        }
      ]
    : []
);
const activeIndex = computed({
  get: () => (items.value.length ? 0 : null),
  set: index => {
    if (index === null) entry.value = null;
  }
});

watch(
  [() => props.workId, () => entry.value?.id, () => props.trashed],
  async ([workId, entryId, trashed]) => {
    const seq = ++loadSequence;
    metadata.value = null;
    copiedPrompt.value = false;
    if (!workId || !entryId || !hasDesktopApi()) return;
    try {
      const record = await requestCreation('getImageGeneration', {
        workId,
        entryId,
        ...(trashed ? { trashed: true } : {})
      });
      if (seq === loadSequence) metadata.value = record;
    } catch {
      if (seq === loadSequence) metadata.value = null;
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  loadSequence++;
  if (copiedTimer) clearTimeout(copiedTimer);
});

const hasDirectRegenerateListener = computed(() => Boolean(instance?.vnode.props?.onRegenerate));
const hasDirectOpenSessionListener = computed(() => Boolean(instance?.vnode.props?.onOpenSession));
const canRegenerate = computed(
  () =>
    Boolean(metadata.value) && (hasDirectRegenerateListener.value || Boolean(filePreviewHandlers.value?.onRegenerate))
);
const canOpenSession = computed(
  () =>
    Boolean(metadata.value?.sourceSessionId) &&
    (hasDirectOpenSessionListener.value || Boolean(filePreviewHandlers.value?.onOpenSession))
);

const extraParamItems = computed(() => {
  const params = metadata.value?.params;
  if (!params) return [];
  const list: string[] = [];
  if (params.seed !== undefined) list.push(`Seed ${params.seed}`);
  if (params.steps !== undefined) list.push(`Steps ${params.steps}`);
  if (params.cfgScale !== undefined) list.push(`CFG ${params.cfgScale}`);
  if (params.samplerName) list.push(params.samplerName);
  if (params.denoisingStrength !== undefined) list.push(`重绘 ${params.denoisingStrength}`);
  return list;
});

function formatProvider(provider: string): string {
  return providerLabels[provider] ?? provider;
}

function formatReferenceKind(kind: ImageReferenceSummary['kind']): string {
  if (kind === 'entry') return '资料';
  if (kind === 'attachment') return '附件';
  return '本机';
}

async function copyPrompt() {
  const text = metadata.value?.prompt;
  if (!text || !navigator.clipboard?.writeText) return;
  try {
    await navigator.clipboard.writeText(text);
    copiedPrompt.value = true;
    if (copiedTimer) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      copiedPrompt.value = false;
    }, 1800);
  } catch {
    // 剪贴板在部分受限上下文不可写时静默忽略。
  }
}

function handleRegenerate() {
  const current = metadata.value;
  if (!current) return;
  entry.value = null;
  if (hasDirectRegenerateListener.value) emit('regenerate', current);
  else filePreviewHandlers.value?.onRegenerate?.(current);
}

function handleOpenSession() {
  const sessionId = metadata.value?.sourceSessionId;
  if (!sessionId) return;
  entry.value = null;
  if (hasDirectOpenSessionListener.value) emit('openSession', sessionId);
  else filePreviewHandlers.value?.onOpenSession?.(sessionId);
}
</script>

<template>
  <AppImageLightbox
    v-model:active-index="activeIndex"
    :items="items"
    :aside-available="Boolean(metadata)"
    aside-label="生成信息"
  >
    <template #aside>
      <div v-if="metadata" class="file-preview-provenance">
        <header class="file-preview-provenance-header">
          <h2 class="file-preview-provenance-title">生成信息</h2>
          <AppBadge>{{ metadata.source === 'agent' ? 'Agent 生成' : '手动生成' }}</AppBadge>
        </header>

        <section class="file-preview-provenance-block">
          <div class="file-preview-provenance-label-row">
            <span class="file-preview-provenance-label">提示词</span>
            <AppButton type="button" size="xs" variant="ghost" @click="copyPrompt">
              {{ copiedPrompt ? '已复制' : '复制提示词' }}
            </AppButton>
          </div>
          <p class="file-preview-provenance-text">{{ metadata.prompt }}</p>
        </section>

        <section v-if="metadata.negativePrompt" class="file-preview-provenance-block">
          <span class="file-preview-provenance-label">负向提示词</span>
          <p class="file-preview-provenance-text">{{ metadata.negativePrompt }}</p>
        </section>

        <dl class="file-preview-provenance-meta">
          <div>
            <dt>模型与接口</dt>
            <dd>
              <template v-if="metadata.params?.profileName">{{ metadata.params.profileName }} · </template>
              {{ formatProvider(metadata.provider) }}
              <template v-if="metadata.model"> · {{ metadata.model }}</template>
            </dd>
          </div>
          <div v-if="metadata.aspectRatio || metadata.size">
            <dt>画幅与清晰度</dt>
            <dd>{{ [metadata.aspectRatio, metadata.size].filter(Boolean).join(' · ') }}</dd>
          </div>
          <div v-if="extraParamItems.length > 0">
            <dt>高级参数</dt>
            <dd>{{ extraParamItems.join(' · ') }}</dd>
          </div>
          <div v-if="metadata.references.length > 0">
            <dt>参考图</dt>
            <dd>
              <ul class="file-preview-provenance-refs">
                <li v-for="(refItem, idx) in metadata.references" :key="`${refItem.kind}-${idx}`">
                  <span>{{ refItem.label }}</span>
                  <span class="file-preview-provenance-ref-kind">{{ formatReferenceKind(refItem.kind) }}</span>
                </li>
              </ul>
            </dd>
          </div>
          <div>
            <dt>生成时间</dt>
            <dd>{{ dateFormatter.format(metadata.createdAt) }}</dd>
          </div>
        </dl>

        <div v-if="canRegenerate || canOpenSession" class="file-preview-provenance-actions">
          <AppButton v-if="canRegenerate" type="button" size="sm" variant="primary" @click="handleRegenerate">
            以此参数再生成
          </AppButton>
          <AppButton v-if="canOpenSession" type="button" size="sm" variant="outline" @click="handleOpenSession">
            查看来源会话
          </AppButton>
        </div>
      </div>
    </template>
  </AppImageLightbox>
</template>

<style scoped lang="scss">
.file-preview-provenance {
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-size: var(--ui-caption-size);
}

.file-preview-provenance-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.file-preview-provenance-title {
  margin: 0;
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 600;
}

.file-preview-provenance-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.file-preview-provenance-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.file-preview-provenance-label {
  color: var(--muted-foreground);
  font-weight: 500;
}

.file-preview-provenance-text {
  margin: 0;
  padding: 8px;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
  color: var(--foreground);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.file-preview-provenance-meta {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.file-preview-provenance-meta > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.file-preview-provenance-meta dt {
  color: var(--muted-foreground);
  font-weight: 500;
}

.file-preview-provenance-meta dd {
  margin: 0;
  color: var(--foreground);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.file-preview-provenance-refs {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-preview-provenance-refs li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.file-preview-provenance-ref-kind {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
  color: var(--muted-foreground);
}

.file-preview-provenance-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}
</style>

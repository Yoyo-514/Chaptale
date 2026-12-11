<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import type {
  ImageAspectRatio,
  ImageGenerationReferenceInput,
  ImageProfileView,
  ImageResolutionSize
} from '@chaptale/agent-host/protocol';
import { isImageFile, type Entry } from '@chaptale/creation/contracts';

import { AppButton } from '@/components/AppButton';
import { AppCollapsible } from '@/components/AppCollapsible';
import { AppDropdownMenu, AppDropdownMenuItem } from '@/components/AppDropdownMenu';
import { AppForm } from '@/components/AppForm';
import { AppInput } from '@/components/AppInput';
import { AppNumberInput } from '@/components/AppNumberInput';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { AppTextarea } from '@/components/AppTextarea';
import { AppTooltip } from '@/components/AppTooltip';
import { readEntryImage, useCreationStore } from '@/features/creation';
import { useSettingsStore } from '@/features/settings';
import { getDesktopApi, hasDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { useAgentStore } from '../store';
import {
  aspectRatioOptions,
  comfyPlaceholderList,
  formatImageProviderLabel,
  getImageApiDescriptor,
  resolutionSizeOptions
} from './constants';
import { useImageGenerationStore } from './store';

interface DraftReference {
  id: string;
  kind: 'entry' | 'path' | 'bytes';
  label: string;
  previewUrl?: string;
  ownsObjectUrl?: boolean;
  entryId?: string;
  path?: string;
  mimeType?: string;
  data?: Uint8Array;
}

const props = defineProps<{
  workId: string;
}>();

const emit = defineEmits<{
  generated: [];
}>();

const UNSET = '__unset__';
const comfyImagePlaceholder = comfyPlaceholderList[comfyPlaceholderList.length - 1] ?? '';

const agent = useAgentStore();
const creation = useCreationStore();
const settings = useSettingsStore();
const images = useImageGenerationStore();

const selectedProfileId = ref('');
const preferredProfileId = ref<string>();
const prompt = ref('');
const negativePrompt = ref('');
const aspectRatio = ref<string>(UNSET);
const size = ref<string>(UNSET);
const seed = ref<number>();
const steps = ref<number>();
const cfgScale = ref<number>();
const samplerName = ref('');
const denoisingStrength = ref<number>();
const advancedOpen = ref(false);
const references = ref<DraftReference[]>([]);
const dragging = ref(false);
const error = ref('');

let disposed = false;
let appliedPrefillVersion = 0;

const profiles = computed(() => images.profiles);
const selectedProfile = computed<ImageProfileView | undefined>(() => {
  if (profiles.value.length === 0) return undefined;
  return profiles.value.find(item => item.id === selectedProfileId.value) ?? images.defaultProfile ?? profiles.value[0];
});
const isLocalProtocol = computed(
  () => selectedProfile.value?.api === 'sd-webui' || selectedProfile.value?.api === 'comfyui'
);
const referencesSupported = computed(() => {
  const profile = selectedProfile.value;
  if (!profile) return false;
  if (profile.api === 'comfyui') {
    return Boolean(profile.supportsReferenceImages) || Boolean(profile.comfyWorkflowJson?.includes('{{image_1}}'));
  }
  const desc = getImageApiDescriptor(profile.api);
  return profile.supportsReferenceImages ?? desc.defaultSupportsReferences;
});
const resourceImages = computed<Entry[]>(() => {
  if (creation.workId !== props.workId) return [];
  return creation.entries.filter(item => item.section === 'resource' && isImageFile(item));
});
const canGenerate = computed(
  () => Boolean(selectedProfile.value) && Boolean(prompt.value.trim()) && !images.generating && agent.connected
);

function releaseReference(item: DraftReference) {
  if (item.ownsObjectUrl && item.previewUrl) {
    URL.revokeObjectURL(item.previewUrl);
  }
}

function clearReferences(predicate?: (item: DraftReference) => boolean) {
  const keep: DraftReference[] = [];
  for (const item of references.value) {
    if (!predicate || predicate(item)) releaseReference(item);
    else keep.push(item);
  }
  references.value = keep;
}

function removeReference(id: string) {
  clearReferences(item => item.id === id);
}

async function loadEntryThumbnail(refId: string, workId: string, entryId: string) {
  if (!hasDesktopApi()) return;
  try {
    const blob = await readEntryImage(workId, entryId);
    if (disposed) return;
    const stillPresent = references.value.some(item => item.id === refId);
    if (!stillPresent) return;
    const url = URL.createObjectURL(blob);
    references.value = references.value.map(item =>
      item.id === refId ? { ...item, previewUrl: url, ownsObjectUrl: true } : item
    );
  } catch {
    // 缩略图读取失败不影响提交参考图。
  }
}

function addEntryReference(entry: Entry) {
  if (references.value.some(item => item.kind === 'entry' && item.entryId === entry.id)) return;
  const refId = `entry:${entry.id}`;
  references.value = [
    ...references.value,
    {
      id: refId,
      kind: 'entry',
      label: entry.title,
      entryId: entry.id
    }
  ];
  void loadEntryThumbnail(refId, props.workId, entry.id);
}

async function pickLocalReferences() {
  if (!hasDesktopApi()) return;
  const select = getDesktopApi().agentHost.selectReferenceImages;
  if (!select) return;
  try {
    const picked = await select();
    if (!picked?.length || disposed) return;
    const next = [...references.value];
    for (const file of picked) {
      if (next.some(item => item.kind === 'path' && item.path === file.path)) continue;
      next.push({
        id: `path:${file.path}`,
        kind: 'path',
        label: file.name,
        path: file.path,
        ...(file.previewDataUrl ? { previewUrl: file.previewDataUrl } : {})
      });
    }
    references.value = next;
  } catch (cause) {
    error.value = toErrorMessage(cause);
  }
}

async function addBrowserImageFiles(files: readonly File[], fallbackPrefix: string) {
  const pictures = files.filter(file => file.type.startsWith('image/'));
  if (!pictures.length) return;
  const added: DraftReference[] = [];
  for (const [index, file] of pictures.entries()) {
    const buffer = await file.arrayBuffer();
    if (disposed) {
      for (const item of added) releaseReference(item);
      return;
    }
    const bytes = new Uint8Array(buffer);
    const mimeType = file.type || 'image/png';
    const ext = mimeType.includes('jpeg') ? '.jpg' : mimeType.includes('webp') ? '.webp' : '.png';
    const label = file.name?.trim() || `${fallbackPrefix}-${index + 1}${ext}`;
    const previewUrl = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
    added.push({
      id: `bytes:${crypto.randomUUID()}`,
      kind: 'bytes',
      label,
      mimeType,
      data: bytes,
      previewUrl,
      ownsObjectUrl: true
    });
  }
  references.value = [...references.value, ...added];
}

function handlePaste(event: ClipboardEvent) {
  if (!referencesSupported.value) return;
  const files = [...(event.clipboardData?.files ?? [])].filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  event.preventDefault();
  void addBrowserImageFiles(files, '粘贴参考图');
}

function handleDrop(event: DragEvent) {
  dragging.value = false;
  if (!referencesSupported.value) return;
  const files = [...(event.dataTransfer?.files ?? [])].filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  void addBrowserImageFiles(files, '拖入参考图');
}

function applyProfileDefaults(profile: ImageProfileView | undefined) {
  if (!profile) return;
  if (aspectRatio.value === UNSET && profile.defaults?.aspectRatio) {
    aspectRatio.value = profile.defaults.aspectRatio;
  }
  if (size.value === UNSET && profile.defaults?.size) {
    size.value = profile.defaults.size;
  }
}

watch(
  profiles,
  list => {
    if (list.length === 0) {
      selectedProfileId.value = '';
      return;
    }
    if (preferredProfileId.value && list.some(item => item.id === preferredProfileId.value)) {
      selectedProfileId.value = preferredProfileId.value;
      preferredProfileId.value = undefined;
      return;
    }
    if (!list.some(item => item.id === selectedProfileId.value)) {
      const next = images.defaultProfile ?? list[0]!;
      selectedProfileId.value = next.id;
      applyProfileDefaults(next);
    }
  },
  { immediate: true }
);

watch(
  () => props.workId,
  () => {
    clearReferences(item => item.kind === 'entry');
    error.value = '';
  }
);

watch(
  () => images.prefill?.version,
  version => {
    const prefill = images.prefill;
    if (!prefill || !version || version === appliedPrefillVersion) return;
    appliedPrefillVersion = version;
    prompt.value = prefill.prompt;
    negativePrompt.value = prefill.negativePrompt ?? '';
    aspectRatio.value = prefill.aspectRatio ?? UNSET;
    size.value = prefill.size ?? UNSET;
    seed.value = prefill.seed;
    steps.value = prefill.steps;
    cfgScale.value = prefill.cfgScale;
    samplerName.value = prefill.samplerName ?? '';
    denoisingStrength.value = prefill.denoisingStrength;
    if (prefill.profileId) {
      if (profiles.value.some(item => item.id === prefill.profileId)) {
        selectedProfileId.value = prefill.profileId;
        preferredProfileId.value = undefined;
      } else {
        preferredProfileId.value = prefill.profileId;
      }
    }
    clearReferences();
    if (prefill.referenceEntryIds?.length && creation.workId === props.workId) {
      for (const entryId of prefill.referenceEntryIds) {
        const entry = creation.entries.find(item => item.id === entryId && isImageFile(item));
        if (entry) addEntryReference(entry);
      }
    }
    if (
      prefill.negativePrompt ||
      prefill.seed !== undefined ||
      prefill.steps !== undefined ||
      prefill.cfgScale !== undefined ||
      prefill.samplerName ||
      prefill.denoisingStrength !== undefined
    ) {
      advancedOpen.value = true;
    }
    error.value = '';
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  disposed = true;
  clearReferences();
});

function buildReferenceInputs(): ImageGenerationReferenceInput[] | undefined {
  if (!referencesSupported.value || references.value.length === 0) return undefined;
  const list: ImageGenerationReferenceInput[] = [];
  for (const item of references.value) {
    if (item.kind === 'entry' && item.entryId) {
      list.push({ kind: 'entry', entryId: item.entryId });
    } else if (item.kind === 'path' && item.path) {
      list.push({ kind: 'path', path: item.path, name: item.label });
    } else if (item.kind === 'bytes' && item.data) {
      list.push({
        kind: 'bytes',
        name: item.label,
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        data: item.data
      });
    }
  }
  return list.length > 0 ? list : undefined;
}

async function submit() {
  if (!canGenerate.value || !selectedProfile.value) return;
  error.value = '';
  try {
    await images.generateManual({
      workId: props.workId,
      profileId: selectedProfile.value.id,
      prompt: prompt.value.trim(),
      ...(negativePrompt.value.trim() ? { negativePrompt: negativePrompt.value.trim() } : {}),
      ...(aspectRatio.value !== UNSET ? { aspectRatio: aspectRatio.value as ImageAspectRatio } : {}),
      ...(size.value !== UNSET ? { size: size.value as ImageResolutionSize } : {}),
      ...(seed.value !== undefined ? { seed: seed.value } : {}),
      ...(isLocalProtocol.value && steps.value !== undefined ? { steps: steps.value } : {}),
      ...(isLocalProtocol.value && cfgScale.value !== undefined ? { cfgScale: cfgScale.value } : {}),
      ...(isLocalProtocol.value && samplerName.value.trim() ? { samplerName: samplerName.value.trim() } : {}),
      ...(isLocalProtocol.value && denoisingStrength.value !== undefined
        ? { denoisingStrength: denoisingStrength.value }
        : {}),
      references: buildReferenceInputs()
    });
    emit('generated');
  } catch (cause) {
    error.value = toErrorMessage(cause);
  }
}

function handleKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && canGenerate.value) {
    event.preventDefault();
    void submit();
  }
}

function stopGeneration() {
  void images.cancelGeneration().catch(cause => {
    error.value = toErrorMessage(cause);
  });
}

function referenceKindLabel(kind: DraftReference['kind']): string {
  if (kind === 'entry') return '资料';
  if (kind === 'path') return '本机';
  return '粘贴';
}
</script>

<template>
  <section class="image-gen-form-section" aria-label="生成参数" @paste="handlePaste">
    <div v-if="images.loaded && profiles.length === 0" class="image-gen-empty-profiles">
      <span class="i-mingcute-pic-line image-gen-empty-icon" aria-hidden="true" />
      <p class="image-gen-empty-title">尚未配置图像生成服务</p>
      <p class="image-gen-empty-desc">
        支持 OpenAI、Gemini、OpenRouter 以及本地 Stable Diffusion WebUI 与 ComfyUI 工作流。
      </p>
      <AppButton type="button" size="sm" variant="primary" @click="settings.openPanel('images')">
        前往图像生成设置
      </AppButton>
    </div>

    <AppForm v-else class="agent-form image-gen-form" :disabled="images.generating" @submit="submit">
      <div class="image-gen-profile-row">
        <label class="image-gen-profile-field">
          生图档案
          <AppSelect v-model="selectedProfileId" aria-label="生图档案" :disabled="profiles.length === 0">
            <AppSelectItem v-for="profile in profiles" :key="profile.id" :value="profile.id">
              {{ profile.name }}（{{ formatImageProviderLabel(profile.api) }}）
            </AppSelectItem>
          </AppSelect>
        </label>
      </div>

      <label>
        提示词
        <AppTextarea
          v-model="prompt"
          :rows="4"
          placeholder="描述画面主体、光线、构图与氛围…（Ctrl+Enter 立即生成）"
          @keydown="handleKeydown"
        />
      </label>

      <div class="image-gen-pair">
        <label>
          画幅比例
          <AppSelect v-model="aspectRatio" aria-label="画幅比例">
            <AppSelectItem :value="UNSET">档案默认</AppSelectItem>
            <AppSelectItem v-for="opt in aspectRatioOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </AppSelectItem>
          </AppSelect>
        </label>
        <label>
          清晰度
          <AppSelect v-model="size" aria-label="清晰度">
            <AppSelectItem :value="UNSET">档案默认</AppSelectItem>
            <AppSelectItem v-for="opt in resolutionSizeOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </AppSelectItem>
          </AppSelect>
        </label>
      </div>

      <div
        v-if="referencesSupported"
        class="image-gen-refs"
        :class="{ 'is-dragging': dragging }"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="handleDrop"
      >
        <div class="image-gen-refs-header">
          <span class="image-gen-refs-title">参考图（可选）</span>
          <div class="image-gen-refs-actions">
            <AppDropdownMenu v-if="resourceImages.length > 0" align="end" content-size="sm">
              <template #trigger>
                <AppButton type="button" size="xs" variant="ghost" :disabled="images.generating">资料图片</AppButton>
              </template>
              <AppDropdownMenuItem
                v-for="entry in resourceImages"
                :key="entry.id"
                density="sm"
                @select="addEntryReference(entry)"
              >
                {{ entry.title }}
              </AppDropdownMenuItem>
            </AppDropdownMenu>
            <AppButton
              type="button"
              size="xs"
              variant="ghost"
              :disabled="images.generating || !hasDesktopApi()"
              @click="pickLocalReferences"
            >
              本机选图
            </AppButton>
          </div>
        </div>

        <ul v-if="references.length > 0" class="image-gen-ref-list" aria-label="已选参考图">
          <li v-for="item in references" :key="item.id" class="image-gen-ref-item">
            <img v-if="item.previewUrl" class="image-gen-ref-thumb" :src="item.previewUrl" :alt="item.label" />
            <span v-else class="image-gen-ref-thumb image-gen-ref-thumb-fallback">
              <span class="i-mingcute-pic-line size-4" aria-hidden="true" />
            </span>
            <div class="image-gen-ref-info">
              <span class="image-gen-ref-name" :title="item.label">{{ item.label }}</span>
              <span class="image-gen-ref-kind">{{ referenceKindLabel(item.kind) }}</span>
            </div>
            <AppTooltip text="移除参考图">
              <AppButton
                type="button"
                icon
                size="xs"
                variant="ghost"
                :aria-label="`移除参考图 ${item.label}`"
                :disabled="images.generating"
                @click="removeReference(item.id)"
              >
                <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
              </AppButton>
            </AppTooltip>
          </li>
        </ul>
        <p v-else class="image-gen-refs-hint">支持从资料/本机选取，或直接粘贴、拖放图片到此处。</p>
      </div>
      <p v-else-if="selectedProfile" class="agent-field-help">
        当前档案未启用参考图输入（如需图生图，可在图像生成设置中开启或添加
        <code>{{ comfyImagePlaceholder }}</code> 占位符）。
      </p>

      <AppCollapsible
        v-model="advancedOpen"
        title="高级参数"
        :description="isLocalProtocol ? '负向提示词、种子、步数与重绘参数' : '负向提示词与随机种子'"
      >
        <div class="image-gen-advanced">
          <label>
            负向提示词
            <AppTextarea v-model="negativePrompt" :rows="2" placeholder="不希望出现在画面中的元素（可选）" />
          </label>
          <div class="image-gen-pair">
            <label>
              随机种子（Seed）
              <AppNumberInput v-model="seed" :min="-1" :step="1" placeholder="留空随机" />
            </label>
            <label v-if="isLocalProtocol">
              迭代步数（Steps）
              <AppNumberInput v-model="steps" :min="1" :max="150" :step="1" placeholder="档案默认" />
            </label>
          </div>
          <template v-if="isLocalProtocol">
            <div class="image-gen-pair">
              <label>
                引导系数（CFG）
                <AppNumberInput v-model="cfgScale" :min="1" :max="30" :step="0.5" placeholder="档案默认" />
              </label>
              <label>
                重绘幅度（Denoise）
                <AppNumberInput v-model="denoisingStrength" :min="0" :max="1" :step="0.05" placeholder="档案默认" />
              </label>
            </div>
            <label>
              采样器名称
              <AppInput v-model="samplerName" autocomplete="off" placeholder="例如 DPM++ 2M Karras（留空用默认）" />
            </label>
          </template>
        </div>
      </AppCollapsible>

      <p v-if="error" role="alert" class="agent-error">{{ error }}</p>

      <div class="image-gen-submit-row">
        <AppButton v-if="!images.generating" type="submit" variant="primary" :disabled="!canGenerate">
          生成图片
        </AppButton>
        <template v-else>
          <AppButton type="button" variant="outline" @click="stopGeneration">停止生成</AppButton>
          <span class="image-gen-running-hint" aria-live="polite">正在生成图片…</span>
        </template>
      </div>
    </AppForm>
  </section>
</template>

<style scoped lang="scss">
.image-gen-form-section {
  display: flex;
  flex-direction: column;
  padding: 12px;
  border-bottom: 1px solid var(--border-subtle);
}

.image-gen-empty-profiles {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px 8px;
  text-align: center;
}

.image-gen-empty-icon {
  width: 28px;
  height: 28px;
  color: var(--muted-foreground);
}

.image-gen-empty-title {
  margin: 0;
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 600;
}

.image-gen-empty-desc {
  margin: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
}

.image-gen-form {
  gap: 10px;
}

.image-gen-profile-row {
  display: flex;
  gap: 8px;
}

.image-gen-profile-field {
  flex: 1;
  min-width: 0;
}

.image-gen-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.image-gen-refs {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface);
  transition:
    border-color 150ms ease,
    background-color 150ms ease;
}

.image-gen-refs.is-dragging {
  border-color: var(--ring);
  background: color-mix(in srgb, var(--primary) 8%, transparent);
}

.image-gen-refs-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.image-gen-refs-title {
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  font-weight: 500;
}

.image-gen-refs-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.image-gen-refs-hint {
  margin: 0;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.45;
}

.image-gen-ref-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.image-gen-ref-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control-sm);
  background: var(--surface-muted);
}

.image-gen-ref-thumb {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border-radius: var(--radius-control-sm);
  object-fit: cover;
  background: var(--surface);
}

.image-gen-ref-thumb-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted-foreground);
}

.image-gen-ref-info {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.image-gen-ref-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--foreground);
  font-size: var(--ui-caption-size);
}

.image-gen-ref-kind {
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}

.image-gen-advanced {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
}

.image-gen-submit-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.image-gen-running-hint {
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
</style>

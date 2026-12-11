<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import type {
  ImageAspectRatio,
  ImageGenerationApi,
  ImageProfileSave,
  ImageProfileView,
  ImageResolutionSize
} from '@chaptale/agent-host/protocol';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppCheckbox } from '@/components/AppCheckbox';
import { AppCollapsible } from '@/components/AppCollapsible';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppForm } from '@/components/AppForm';
import { AppInput } from '@/components/AppInput';
import { AppNumberInput } from '@/components/AppNumberInput';
import { AppScrollArea } from '@/components/AppScrollArea';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { AppSwitch } from '@/components/AppSwitch';
import { AppTextarea } from '@/components/AppTextarea';
import { AppTooltip } from '@/components/AppTooltip';
import { SettingsSectionView as SettingsSection } from '@/features/settings';
import { toErrorMessage } from '@/utils/desktop-api';

import {
  aspectRatioOptions,
  comfyPlaceholderList,
  formatImageProviderLabel,
  getImageApiDescriptor,
  imageApiOptions,
  profileViewToSave,
  resolutionSizeOptions,
  settingsViewToSave,
  toPlainImageDefaults
} from '../images/constants';
import { useImageGenerationStore } from '../images/store';
import { useAgentStore } from '../store';

interface HeaderRow {
  key: string;
  value: string;
}

const UNSET = '__unset__';
const agent = useAgentStore();
const images = useImageGenerationStore();

const current = ref<ImageProfileView>();
const profileId = ref('');
const name = ref('');
const api = ref<ImageGenerationApi>('openai-images');
const baseUrl = ref('https://api.openai.com/v1');
const apiKey = ref('');
const clearApiKey = ref(false);
const model = ref('');
const supportsReferenceImages = ref(true);
const comfyWorkflowJson = ref('');

const defaultAspectRatio = ref<string>(UNSET);
const defaultSize = ref<string>(UNSET);
const defaultNegativePrompt = ref('');
const defaultSteps = ref<number>();
const defaultCfgScale = ref<number>();
const defaultSamplerName = ref('');
const defaultDenoisingStrength = ref<number>();

const headerRows = ref<HeaderRow[]>([]);
const defaultsOpen = ref(false);
const headersOpen = ref(false);
const discoveredModels = ref<string[]>([]);

const loading = ref(true);
const pending = ref('');
const error = ref('');
const status = ref('');

const descriptor = computed(() => getImageApiDescriptor(api.value));
const profiles = computed(() => images.settings?.profiles ?? []);
const defaultProfileId = computed(() => images.settings?.defaultProfileId ?? null);
const allowAgent = computed(() => images.settings?.allowAgent ?? false);
const canSave = computed(() => !pending.value && !loading.value && agent.connected);

function createDraftId(targetApi: ImageGenerationApi): string {
  const prefix = targetApi.split('-')[0] || 'profile';
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function edit(profile?: ImageProfileView) {
  current.value = profile;
  if (profile) {
    profileId.value = profile.id;
    name.value = profile.name;
    api.value = profile.api;
    baseUrl.value = profile.baseUrl;
    model.value = profile.model;
    const desc = getImageApiDescriptor(profile.api);
    supportsReferenceImages.value = profile.supportsReferenceImages ?? desc.defaultSupportsReferences;
    comfyWorkflowJson.value = profile.comfyWorkflowJson ?? '';
    defaultAspectRatio.value = profile.defaults?.aspectRatio ?? UNSET;
    defaultSize.value = profile.defaults?.size ?? UNSET;
    defaultNegativePrompt.value = profile.defaults?.negativePrompt ?? '';
    defaultSteps.value = profile.defaults?.steps;
    defaultCfgScale.value = profile.defaults?.cfgScale;
    defaultSamplerName.value = profile.defaults?.samplerName ?? '';
    defaultDenoisingStrength.value = profile.defaults?.denoisingStrength;
    headerRows.value = Object.entries(profile.headers ?? {}).map(([key, value]) => ({ key, value }));
    defaultsOpen.value = Boolean(profile.defaults && Object.keys(profile.defaults).length > 0);
    headersOpen.value = headerRows.value.length > 0;
  } else {
    const desc = getImageApiDescriptor('openai-images');
    profileId.value = createDraftId('openai-images');
    name.value = '';
    api.value = 'openai-images';
    baseUrl.value = desc.defaultBaseUrl;
    model.value = '';
    supportsReferenceImages.value = desc.defaultSupportsReferences;
    comfyWorkflowJson.value = '';
    defaultAspectRatio.value = UNSET;
    defaultSize.value = UNSET;
    defaultNegativePrompt.value = '';
    defaultSteps.value = undefined;
    defaultCfgScale.value = undefined;
    defaultSamplerName.value = '';
    defaultDenoisingStrength.value = undefined;
    headerRows.value = [];
    defaultsOpen.value = false;
    headersOpen.value = false;
  }
  apiKey.value = '';
  clearApiKey.value = false;
  discoveredModels.value = [];
  error.value = '';
  status.value = '';
}

function handleApiChange(nextValue: string) {
  const previousDesc = getImageApiDescriptor(api.value);
  const nextApi = nextValue as ImageGenerationApi;
  const nextDesc = getImageApiDescriptor(nextApi);
  api.value = nextApi;
  if (!baseUrl.value.trim() || baseUrl.value.trim() === previousDesc.defaultBaseUrl) {
    baseUrl.value = nextDesc.defaultBaseUrl;
  }
  if (!current.value) {
    profileId.value = createDraftId(nextApi);
    supportsReferenceImages.value = nextDesc.defaultSupportsReferences;
  }
  discoveredModels.value = [];
  status.value = '';
}

function addHeaderRow() {
  headerRows.value = [...headerRows.value, { key: '', value: '' }];
  headersOpen.value = true;
}

function removeHeaderRow(index: number) {
  headerRows.value = headerRows.value.filter((_, idx) => idx !== index);
}

function buildHeaders(): Record<string, string> | undefined {
  const entries = headerRows.value
    .map(row => [row.key.trim(), row.value] as const)
    .filter(([key, value]) => key.length > 0 || value.trim().length > 0);
  if (entries.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!key) throw new Error('自定义请求头名称不能为空');
    result[key] = value;
  }
  return result;
}

function buildProfileSave(): ImageProfileSave {
  const headers = buildHeaders();
  const defaults = toPlainImageDefaults({
    aspectRatio: defaultAspectRatio.value === UNSET ? undefined : (defaultAspectRatio.value as ImageAspectRatio),
    size: defaultSize.value === UNSET ? undefined : (defaultSize.value as ImageResolutionSize),
    negativePrompt: defaultNegativePrompt.value || undefined,
    steps: defaultSteps.value,
    cfgScale: defaultCfgScale.value,
    samplerName: defaultSamplerName.value || undefined,
    denoisingStrength: defaultDenoisingStrength.value
  });
  const trimmedKey = apiKey.value.trim();
  return {
    id: (current.value?.id ?? profileId.value).trim() || createDraftId(api.value),
    name: name.value.trim(),
    api: api.value,
    baseUrl: baseUrl.value.trim(),
    model: model.value.trim(),
    supportsReferenceImages: supportsReferenceImages.value,
    ...(headers ? { headers } : {}),
    ...(defaults ? { defaults } : {}),
    ...(api.value === 'comfyui' ? { comfyWorkflowJson: comfyWorkflowJson.value } : {}),
    ...(clearApiKey.value && !trimmedKey ? { clearApiKey: true } : {}),
    ...(trimmedKey ? { apiKey: trimmedKey } : {})
  };
}

async function run(label: string, action: () => Promise<void>) {
  pending.value = label;
  error.value = '';
  status.value = '';
  try {
    await action();
  } catch (cause) {
    error.value = toErrorMessage(cause);
  } finally {
    pending.value = '';
  }
}

async function load(selectId?: string) {
  const view = await images.loadSettings(true);
  if (!view) {
    if (images.error) error.value = images.error;
    return;
  }
  const next = selectId
    ? view.profiles.find(item => item.id === selectId)
    : (view.profiles.find(item => item.id === view.defaultProfileId) ?? view.profiles[0]);
  edit(next);
}

onMounted(async () => {
  await agent.connect();
  try {
    if (agent.connected) await load();
  } catch (cause) {
    error.value = toErrorMessage(cause);
  } finally {
    loading.value = false;
  }
});

function toggleAllowAgent(enabled: boolean) {
  return run('toggle', async () => {
    await images.setAllowAgent(enabled);
    status.value = enabled
      ? '已开启全局 Agent 自动生图，新旧会话均可使用生图工具。'
      : '已关闭全局 Agent 自动生图，仍可随时在生图面板手动生图。';
  });
}

function save() {
  return run('save', async () => {
    const profileSave = buildProfileSave();
    const base = images.settings
      ? settingsViewToSave(images.settings)
      : { allowAgent: false, defaultProfileId: null, profiles: [] };
    const existingIndex = base.profiles.findIndex(item => item.id === profileSave.id);
    const nextProfiles =
      existingIndex === -1
        ? [...base.profiles, profileSave]
        : base.profiles.map((item, idx) => (idx === existingIndex ? profileSave : item));
    const nextDefault = base.defaultProfileId ?? profileSave.id;
    const saved = await images.saveSettings({
      allowAgent: base.allowAgent,
      defaultProfileId: nextDefault,
      profiles: nextProfiles
    });
    edit(saved.profiles.find(item => item.id === profileSave.id) ?? saved.profiles[0]);
    status.value = '生图档案已保存。';
  });
}

function setAsDefault(targetId: string) {
  return run('default', async () => {
    const base = images.settings;
    if (!base) return;
    const saved = await images.saveSettings({
      ...settingsViewToSave(base),
      defaultProfileId: targetId
    });
    const selected = saved.profiles.find(item => item.id === current.value?.id) ?? saved.profiles[0];
    edit(selected);
    status.value = '已设为默认生图档案。';
  });
}

function removeProfile() {
  const target = current.value;
  if (!target) return Promise.resolve();
  return run('delete', async () => {
    const base = images.settings;
    if (!base) return;
    const remaining = base.profiles.filter(item => item.id !== target.id).map(profileViewToSave);
    const nextDefault =
      base.defaultProfileId === target.id ? (remaining[0]?.id ?? null) : (base.defaultProfileId ?? null);
    const saved = await images.saveSettings({
      allowAgent: base.allowAgent,
      defaultProfileId: nextDefault,
      profiles: remaining
    });
    edit(saved.profiles[0]);
    status.value = '已删除该生图档案。';
  });
}

function testConnection() {
  return run('test', async () => {
    const profileSave = buildProfileSave();
    const result = await images.testProfile({
      profile: profileSave,
      ...(current.value ? { existingProfileId: current.value.id } : {})
    });
    if (result.models?.length) {
      discoveredModels.value = result.models;
      if (!model.value.trim()) model.value = result.models[0]!;
    }
    status.value = result.message;
  });
}
</script>

<template>
  <SettingsSection
    title="图像生成"
    title-id="settings-images-title"
    description="配置云端或本地生图档案，并控制对话助手是否允许自动调用生图工具。"
    flush
  >
    <div class="image-global-bar">
      <div class="image-global-copy">
        <span class="image-global-title">允许 Agent 在对话中自动生图</span>
        <span class="image-global-desc">
          默认关闭。关闭后仍可在生图面板手动生图；单个会话也可在会话设置中单独开启或禁用。
        </span>
      </div>
      <AppSwitch
        :model-value="allowAgent"
        :disabled="!canSave"
        aria-label="允许 Agent 在对话中自动生图"
        @update:model-value="toggleAllowAgent"
      />
    </div>

    <div class="image-settings-layout">
      <AppScrollArea class="image-profile-list">
        <nav aria-label="生图档案列表">
          <button
            v-for="profile in profiles"
            :key="profile.id"
            type="button"
            class="image-profile-item"
            :disabled="!!pending"
            :aria-current="current?.id === profile.id ? 'true' : undefined"
            @click="edit(profile)"
          >
            <span class="image-profile-item-head">
              <span class="image-profile-item-name">{{ profile.name }}</span>
              <AppBadge v-if="defaultProfileId === profile.id">默认</AppBadge>
            </span>
            <small>{{ formatImageProviderLabel(profile.api) }} · {{ profile.model }}</small>
          </button>
          <p v-if="loading" class="agent-empty-small">正在读取生图配置…</p>
          <p v-else-if="!profiles.length" class="agent-empty-small">还没有生图档案，在右侧填写并保存即可使用。</p>
          <AppButton type="button" variant="ghost" :disabled="loading || !!pending" @click="edit()">
            <span class="i-mingcute-add-line size-4" aria-hidden="true" />添加档案
          </AppButton>
        </nav>
      </AppScrollArea>

      <AppForm class="image-profile-editor" :disabled="!canSave" @submit="save">
        <AppScrollArea class="agent-settings-scroll" viewport-class="agent-settings-fields">
          <div class="agent-form">
            <header class="image-editor-header">
              <h3>{{ current?.name ?? '添加生图档案' }}</h3>
              <div class="image-editor-actions">
                <AppButton
                  v-if="current && defaultProfileId !== current.id"
                  type="button"
                  variant="ghost"
                  size="sm"
                  :disabled="!canSave"
                  @click="setAsDefault(current.id)"
                >
                  设为默认
                </AppButton>
                <AppAlertDialog
                  v-if="current"
                  :title="`删除生图档案“${current.name}”？`"
                  description="删除后不会影响已保存到资料树或暂存区的图片，其溯源记录仍会保留。"
                  confirm-label="删除"
                  @confirm="removeProfile"
                >
                  <template #trigger>
                    <AppButton type="button" variant="ghost" size="sm" :disabled="!canSave">删除档案</AppButton>
                  </template>
                </AppAlertDialog>
              </div>
            </header>

            <h4 class="image-section-title">接口与模型</h4>
            <div class="agent-form-pair">
              <label>
                档案名称
                <AppInput v-model="name" required autocomplete="off" placeholder="例如 角色立绘 · Gemini" />
              </label>
              <label>
                接口协议
                <AppSelect :model-value="api" aria-label="接口协议" @update:model-value="handleApiChange">
                  <AppSelectItem v-for="option in imageApiOptions" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </AppSelectItem>
                </AppSelect>
              </label>
            </div>

            <label>
              服务地址
              <AppInput
                v-model="baseUrl"
                type="url"
                required
                autocomplete="off"
                :placeholder="descriptor.baseUrlPlaceholder"
              />
            </label>
            <p class="agent-field-help">{{ descriptor.endpointHint }}</p>

            <label>
              API 密钥
              <AppInput
                v-model="apiKey"
                type="password"
                autocomplete="new-password"
                :placeholder="
                  current?.hasApiKey
                    ? '已保存，留空保持不变'
                    : descriptor.localByDefault
                      ? '本地服务通常无需密钥，可留空'
                      : '填入服务商提供的密钥'
                "
              />
            </label>
            <label v-if="current?.hasApiKey && !apiKey.trim()" class="agent-check">
              <AppCheckbox
                :model-value="clearApiKey"
                aria-label="保存时清除已存储的 API 密钥"
                @update:model-value="clearApiKey = $event === true"
              />
              保存时清除已存储的 API 密钥
            </label>

            <div class="image-model-field">
              <label class="image-model-input">
                {{ descriptor.requiresModel ? '模型名称' : '工作流备注名称（可选）' }}
                <AppInput
                  v-model="model"
                  :required="descriptor.requiresModel"
                  autocomplete="off"
                  :placeholder="descriptor.modelPlaceholder"
                />
              </label>
              <AppButton
                v-if="descriptor.supportsModelDiscovery"
                type="button"
                variant="ghost"
                size="sm"
                class="image-discover-button"
                :disabled="!canSave || !baseUrl.trim()"
                @click="testConnection"
              >
                {{ pending === 'test' ? '正在拉取…' : '拉取模型' }}
              </AppButton>
            </div>

            <label v-if="discoveredModels.length > 0">
              从已发现模型中选择
              <AppSelect :model-value="model" aria-label="已发现的本地模型" @update:model-value="model = $event">
                <AppSelectItem v-for="item in discoveredModels" :key="item" :value="item">
                  {{ item }}
                </AppSelectItem>
              </AppSelect>
            </label>

            <label class="agent-check">
              <AppCheckbox
                :model-value="supportsReferenceImages"
                aria-label="此档案支持参考图"
                @update:model-value="supportsReferenceImages = $event === true"
              />
              支持参考图输入（图生图 / 角色一致性）
            </label>

            <template v-if="descriptor.requiresWorkflow">
              <label>
                ComfyUI API 工作流 JSON
                <AppTextarea
                  v-model="comfyWorkflowJson"
                  required
                  :rows="10"
                  spellcheck="false"
                  class="image-workflow-json"
                  placeholder="在 ComfyUI 中开启 Dev Mode，通过 Save (API Format) 导出后粘贴到此…"
                />
              </label>
              <p class="agent-field-help">
                必须包含 <code>{{ comfyPlaceholderList[0] }}</code>，可选占位符：
                <code>{{ comfyPlaceholderList.join(' ') }}</code>
              </p>
            </template>

            <AppCollapsible
              v-model="defaultsOpen"
              variant="plain"
              title="默认生图参数"
              description="未显式指定参数时自动套用这些默认值。"
              class="image-collapsible"
            >
              <div class="agent-form">
                <div class="agent-form-pair">
                  <label>
                    默认画幅比例
                    <AppSelect v-model="defaultAspectRatio" aria-label="默认画幅比例">
                      <AppSelectItem :value="UNSET">由模型默认决定</AppSelectItem>
                      <AppSelectItem v-for="item in aspectRatioOptions" :key="item.value" :value="item.value">
                        {{ item.label }}
                      </AppSelectItem>
                    </AppSelect>
                  </label>
                  <label>
                    默认清晰度档位
                    <AppSelect v-model="defaultSize" aria-label="默认清晰度档位">
                      <AppSelectItem :value="UNSET">由模型默认决定</AppSelectItem>
                      <AppSelectItem v-for="item in resolutionSizeOptions" :key="item.value" :value="item.value">
                        {{ item.label }}
                      </AppSelectItem>
                    </AppSelect>
                  </label>
                </div>

                <label>
                  默认负向提示词
                  <AppTextarea
                    v-model="defaultNegativePrompt"
                    :rows="2"
                    placeholder="例如 水印、低画质、多余手指（仅支持负向提示词的接口生效）"
                  />
                </label>

                <div class="agent-form-pair">
                  <label>
                    采样步数（Steps）
                    <AppNumberInput v-model="defaultSteps" aria-label="默认采样步数" :min="1" placeholder="默认" />
                  </label>
                  <label>
                    引导系数（CFG）
                    <AppNumberInput
                      v-model="defaultCfgScale"
                      aria-label="默认引导系数"
                      :min="0.1"
                      :step="0.5"
                      placeholder="默认"
                    />
                  </label>
                </div>

                <div class="agent-form-pair">
                  <label>
                    采样器名称
                    <AppInput v-model="defaultSamplerName" autocomplete="off" placeholder="例如 DPM++ 2M Karras" />
                  </label>
                  <label>
                    重绘幅度（0 - 1）
                    <AppNumberInput
                      v-model="defaultDenoisingStrength"
                      aria-label="默认重绘幅度"
                      :min="0"
                      :max="1"
                      :step="0.05"
                      placeholder="默认"
                    />
                  </label>
                </div>
              </div>
            </AppCollapsible>

            <AppCollapsible
              v-model="headersOpen"
              variant="plain"
              title="自定义请求头"
              description="部分网关或代理需要额外 HTTP Header（如 HTTP-Referer、X-Title）。"
              class="image-collapsible"
            >
              <div class="agent-form">
                <div v-for="(row, idx) in headerRows" :key="idx" class="image-header-row">
                  <AppInput v-model="row.key" aria-label="请求头名称" placeholder="Header 名称" />
                  <AppInput v-model="row.value" aria-label="请求头值" placeholder="Header 值" />
                  <AppTooltip text="移除该请求头">
                    <AppButton
                      type="button"
                      icon
                      variant="ghost"
                      size="sm"
                      aria-label="移除该请求头"
                      @click="removeHeaderRow(idx)"
                    >
                      <span class="i-mingcute-delete-2-line size-4" aria-hidden="true" />
                    </AppButton>
                  </AppTooltip>
                </div>
                <AppButton type="button" variant="ghost" size="sm" class="self-start" @click="addHeaderRow">
                  <span class="i-mingcute-add-line size-4" aria-hidden="true" />添加请求头
                </AppButton>
              </div>
            </AppCollapsible>

            <p v-if="error || (!agent.connected && agent.error)" role="alert" class="agent-error">
              {{ error || agent.error }}
            </p>
          </div>
        </AppScrollArea>

        <footer class="agent-settings-footer">
          <span v-if="status" role="status">{{ status }}</span>
          <AppButton type="button" :disabled="!canSave || !baseUrl.trim()" @click="testConnection">
            {{ pending === 'test' ? '正在测试…' : '测试连接' }}
          </AppButton>
          <AppButton type="submit" variant="primary" :disabled="!canSave">
            {{ pending === 'save' ? '正在保存…' : '保存' }}
          </AppButton>
        </footer>
      </AppForm>
    </div>
  </SettingsSection>
</template>

<style scoped lang="scss">
.image-global-bar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface-acrylic-subtle);
}

.image-global-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.image-global-title {
  color: var(--foreground);
  font-size: var(--ui-font-size);
  font-weight: 500;
}

.image-global-desc {
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 1.5;
}

.image-settings-layout {
  display: grid;
  min-height: 0;
  flex: 1;
  grid-template-columns: 12.5rem minmax(0, 1fr);
  border-top: 1px solid var(--border-subtle);
}

.image-profile-list {
  min-height: 0;
  padding: 8px;
  border-right: 1px solid var(--border-subtle);
}

.image-profile-list nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.image-profile-item {
  display: flex;
  width: 100%;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-control-sm);
  background: transparent;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;
}

.image-profile-item:hover {
  background: var(--surface-hover);
}

.image-profile-item[aria-current='true'] {
  background: var(--secondary);
  color: var(--primary-solid);
}

.image-profile-item-head {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.image-profile-item-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.image-profile-item small {
  overflow: hidden;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.image-profile-editor {
  display: flex;
  min-height: 0;
  min-width: 0;
  flex-direction: column;
}

.image-editor-header {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.image-editor-header h3 {
  overflow: hidden;
  margin: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.image-editor-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 4px;
}

.image-section-title {
  margin: 4px 0 -2px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  font-weight: 600;
}

.image-model-field {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

.image-model-input {
  flex: 1;
}

.image-discover-button {
  flex-shrink: 0;
}

.image-workflow-json {
  @apply font-mono;
  font-size: var(--ui-caption-size);
}

.image-collapsible {
  border-top: 1px solid var(--border-subtle);
}

.image-header-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) auto;
  align-items: center;
  gap: 8px;
}

@container settings-panel (max-width: 760px) {
  .image-settings-layout {
    grid-template-columns: 10.5rem minmax(0, 1fr);
  }
}
</style>

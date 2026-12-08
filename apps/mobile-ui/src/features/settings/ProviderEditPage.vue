<script setup lang="ts">
import { ref, watch } from 'vue';

import type {
  DiscoveredModel,
  NativeModel,
  NativeProvider,
  ProviderSave,
  ProviderView
} from '@chaptale/agent-host/protocol';

import { getHost } from '@/platform';
import { ConfirmSheet } from '@/shared';

const props = defineProps<{
  provider: ProviderView | null;
  saving: boolean;
}>();

const emit = defineEmits<{
  save: [payload: ProviderSave];
  delete: [id: string];
  notice: [message: string];
}>();

const APIS: { value: NonNullable<NativeProvider['api']>; label: string }[] = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'google-generative-ai', label: 'Google Generative AI' }
];

const providerId = ref('');
const apiType = ref<NonNullable<NativeProvider['api']>>('openai-completions');
const baseUrl = ref('');
const apiKey = ref('');
const showKey = ref(false);
const modelList = ref<NativeModel[]>([]);
const manualModelId = ref('');
const discovered = ref<DiscoveredModel[]>([]);
const discovering = ref(false);
const deleteConfirmOpen = ref(false);

watch(
  () => props.provider,
  current => {
    providerId.value = current?.id ?? '';
    apiType.value = current?.config.api ?? 'openai-completions';
    baseUrl.value = current?.config.baseUrl ?? '';
    apiKey.value = '';
    showKey.value = false;
    modelList.value = current?.config.models
      ? (JSON.parse(JSON.stringify(current.config.models)) as NativeModel[])
      : [];
    manualModelId.value = '';
    discovered.value = [];
  },
  { immediate: true }
);

function handleFocus(event: FocusEvent) {
  const target = event.target as HTMLElement | null;
  target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function addManualModel() {
  const id = manualModelId.value.trim();
  if (!id || modelList.value.some(item => item.id === id)) return;
  modelList.value.push({ id, name: id });
  manualModelId.value = '';
}

function toggleDiscoveredModel(item: DiscoveredModel) {
  const index = modelList.value.findIndex(model => model.id === item.id);
  if (index >= 0) modelList.value.splice(index, 1);
  else modelList.value.push({ id: item.id, name: item.name || item.id });
}

function removeModel(id: string) {
  modelList.value = modelList.value.filter(item => item.id !== id);
}

async function fetchModels() {
  const trimmedUrl = baseUrl.value.trim();
  if (!trimmedUrl) {
    emit('notice', '请先填写 API 地址（Base URL）');
    return;
  }
  discovering.value = true;
  emit('notice', '');
  try {
    discovered.value = await getHost().agent.request('discoverModels', {
      ...(props.provider ? { id: props.provider.id } : {}),
      api: apiType.value,
      baseUrl: trimmedUrl,
      ...(props.provider?.config.headers ? { headers: { ...props.provider.config.headers } } : {}),
      ...(apiKey.value ? { apiKey: apiKey.value } : {})
    });
    if (discovered.value.length === 0) {
      emit('notice', '未拉取到可用模型，可手动输入模型 ID 添加');
    }
  } catch (error) {
    emit('notice', error instanceof Error ? error.message : String(error));
  } finally {
    discovering.value = false;
  }
}

function submit() {
  const id = providerId.value.trim();
  if (!id) {
    emit('notice', '请填写供应商名称 / ID');
    return;
  }
  // 保留界面未展示的原生字段（如自定义 headers 等），避免手机端覆盖丢失。
  const baseConfig: NativeProvider = props.provider
    ? (JSON.parse(JSON.stringify(props.provider.config)) as NativeProvider)
    : {};
  const trimmedUrl = baseUrl.value.trim();
  const config: NativeProvider = {
    ...baseConfig,
    api: apiType.value,
    models: JSON.parse(JSON.stringify(modelList.value)) as NativeModel[]
  };
  if (trimmedUrl) config.baseUrl = trimmedUrl;
  else delete config.baseUrl;

  const payload: ProviderSave = { id, config };
  if (apiKey.value) payload.apiKey = apiKey.value;
  emit('save', payload);
}

defineExpose({ submit, canSave: () => Boolean(providerId.value.trim()) && !props.saving });
</script>

<template>
  <div class="settings-scroll">
    <div class="m-card form-card">
      <label class="field">
        <span class="field-label">供应商名称 / ID</span>
        <input
          v-model="providerId"
          type="text"
          class="m-input"
          :disabled="provider !== null"
          placeholder="例如 openai、deepseek、anthropic"
          autocapitalize="off"
          @focus="handleFocus"
        />
      </label>

      <label class="field">
        <span class="field-label">接口协议</span>
        <select v-model="apiType" class="m-input" @focus="handleFocus">
          <option v-for="item in APIS" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
      </label>

      <label class="field">
        <span class="field-label">API 地址（Base URL）</span>
        <input
          v-model="baseUrl"
          type="url"
          class="m-input"
          placeholder="https://api.openai.com/v1"
          autocapitalize="off"
          spellcheck="false"
          @focus="handleFocus"
        />
      </label>

      <label class="field">
        <span class="field-label">API 密钥</span>
        <div class="key-row">
          <input
            v-model="apiKey"
            class="m-input key-input"
            :type="showKey ? 'text' : 'password'"
            :placeholder="provider?.hasApiKey ? '已保存密钥，留空则保持不变' : '输入 API Key'"
            autocomplete="off"
            @focus="handleFocus"
          />
          <button type="button" class="m-icon-btn" aria-label="切换密钥可见性" @click="showKey = !showKey">
            <span
              :class="showKey ? 'i-mingcute-eye-close-line' : 'i-mingcute-eye-line'"
              class="size-5"
              aria-hidden="true"
            />
          </button>
        </div>
      </label>
    </div>

    <div class="m-card form-card">
      <div class="section-head">
        <span class="section-title">模型列表（{{ modelList.length }}）</span>
        <button type="button" class="m-chip-btn" :disabled="discovering" @click="fetchModels">
          {{ discovering ? '获取中…' : '自动获取模型' }}
        </button>
      </div>

      <div v-if="modelList.length > 0" class="chip-wrap">
        <span v-for="model in modelList" :key="model.id" class="model-chip">
          <span class="chip-text">{{ model.name || model.id }}</span>
          <button type="button" class="chip-del" :aria-label="`移除模型 ${model.id}`" @click="removeModel(model.id)">
            <span class="i-mingcute-close-line size-3.5" aria-hidden="true" />
          </button>
        </span>
      </div>

      <div class="manual-row">
        <input
          v-model="manualModelId"
          type="text"
          class="m-input manual-input"
          placeholder="手动输入模型 ID，如 gpt-4.1"
          autocapitalize="off"
          @focus="handleFocus"
          @keydown.enter.prevent="addManualModel"
        />
        <button type="button" class="m-secondary-btn" :disabled="!manualModelId.trim()" @click="addManualModel">
          添加
        </button>
      </div>

      <div v-if="discovered.length > 0" class="discovered-list">
        <div class="field-label">点选要启用的模型：</div>
        <button
          v-for="item in discovered"
          :key="item.id"
          type="button"
          class="discovered-row"
          :class="{ 'is-selected': modelList.some(model => model.id === item.id) }"
          @click="toggleDiscoveredModel(item)"
        >
          <span class="discovered-name">{{ item.name || item.id }}</span>
          <span
            v-if="modelList.some(model => model.id === item.id)"
            class="i-mingcute-check-line size-4 check-icon"
            aria-hidden="true"
          />
        </button>
      </div>
    </div>

    <button v-if="provider" type="button" class="m-danger-btn delete-provider-btn" @click="deleteConfirmOpen = true">
      删除此供应商
    </button>

    <ConfirmSheet
      v-model:open="deleteConfirmOpen"
      title="删除这个供应商？"
      :message="`将移除供应商「${provider?.id ?? ''}」及其本地配置与密钥。`"
      confirm-label="删除"
      danger
      @confirm="provider && emit('delete', provider.id)"
    />
  </div>
</template>

<style lang="scss" scoped>
.settings-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  padding: 14px 14px max(28px, env(safe-area-inset-bottom));
}

:global(:root[data-keyboard-open='true']) .settings-scroll {
  padding-bottom: 18px;
}

.form-card {
  gap: 12px;
  padding: 14px;
}

.field {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
}

.key-row,
.manual-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.key-input,
.manual-input {
  min-width: 0;
  flex: 1;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.section-title {
  font-size: 15px;
  font-weight: 600;
}

.chip-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.model-chip {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 4px;
  padding: 5px 8px 5px 10px;
  border-radius: 999px;
  background: var(--secondary);
  color: var(--secondary-foreground);
  font-size: 13px;
}

.chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.discovered-list {
  display: flex;
  max-height: 220px;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.discovered-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  width: 100%;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: var(--surface);
  font-size: 13px;
  text-align: left;
  cursor: pointer;

  &.is-selected {
    background: var(--secondary);
    color: var(--secondary-foreground);
  }
}

.discovered-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.check-icon {
  flex-shrink: 0;
  color: var(--primary-solid);
}

.delete-provider-btn {
  width: 100%;
}
</style>

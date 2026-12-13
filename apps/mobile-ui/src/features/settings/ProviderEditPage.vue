<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type {
  ConnectionCredentials,
  DiscoveredModel,
  NativeModel,
  NativeProvider,
  ProviderSave,
  ProviderView
} from '@chaptale/agent-host/protocol';

import { getHost } from '@/platform';
import { ConfirmSheet } from '@/shared';

const props = withDefaults(
  defineProps<{
    provider: ProviderView | null;
    saving: boolean;
    runningModels?: string[];
  }>(),
  {
    runningModels: () => []
  }
);

const emit = defineEmits<{
  save: [payload: ProviderSave];
  delete: [id: string];
  notice: [message: string];
}>();

const APIS: { value: string; label: string }[] = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'google-generative-ai', label: 'Google Generative AI' }
];

/** 跨宿主传递普通对象；JSON 往返同时去掉留空的可选字段。 */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const providerId = ref('');
const config = ref<NativeProvider>({ api: 'openai-completions', models: [] });
const apiKey = ref('');
const from = computed(() => URL.parse(props.provider?.config.baseUrl ?? props.provider?.defaultBaseUrl ?? '')?.origin);
const to = computed(() => URL.parse(config.value.baseUrl ?? props.provider?.defaultBaseUrl ?? '')?.origin);
const changed = computed(() => !!props.provider && (!from.value || from.value !== to.value));
const clearKey = ref(false);
const reuseKey = ref(false);
const reuseHeaders = ref<string[]>([]);
const keyCleared = ref(false);
let typedFor: string | undefined;
const headerNames = computed(() => {
  const old = props.provider?.config;
  const sources = [old, ...(old?.models ?? []), ...Object.values(old?.modelOverrides ?? {})];
  return [...new Set(sources.flatMap(item => Object.keys(item?.headers ?? {})))];
});
function resetChoices() {
  clearKey.value = false;
  reuseKey.value = false;
  reuseHeaders.value = [];
}
watch(to, resetChoices, { flush: 'sync' });
function setKey(key: string) {
  apiKey.value = key;
  typedFor = to.value;
  keyCleared.value = false;
  clearKey.value = false;
  reuseKey.value = false;
}
function finishAddress() {
  if (apiKey.value && typedFor && typedFor !== to.value) {
    apiKey.value = '';
    keyCleared.value = true;
  }
}
function credentials(): ConnectionCredentials {
  finishAddress();
  const input: ConnectionCredentials = {};
  if (apiKey.value) input.apiKey = apiKey.value;
  if (clearKey.value) input.clearApiKey = true;
  if (changed.value && from.value && to.value && (reuseKey.value || reuseHeaders.value.length)) {
    input.transfer = { from: from.value, to: to.value, apiKey: reuseKey.value, headers: [...reuseHeaders.value] };
  }
  return input;
}
const showKey = ref(false);
const manualModelId = ref('');
const discovered = ref<DiscoveredModel[]>([]);
const discovering = ref(false);
const expanded = ref(new Set<NativeModel>());
const jsonOpen = ref(false);
const jsonText = ref('');
const deleteConfirmOpen = ref(false);

const models = computed(() => config.value.models ?? []);
const runningSet = computed(() => new Set(props.runningModels));
const providerBusy = computed(() => {
  const id = props.provider?.id;
  if (!id) return false;
  return props.runningModels.some(key => key.startsWith(`${id}/`));
});

function modelBusy(model: NativeModel): boolean {
  const id = props.provider?.id;
  return Boolean(id && runningSet.value.has(`${id}/${model.id}`));
}

watch(
  () => props.provider,
  current => {
    providerId.value = current?.id ?? '';
    config.value = current ? plain(current.config) : { api: 'openai-completions', models: [] };
    if (!config.value.api) config.value.api = 'openai-completions';
    setKey('');
    resetChoices();
    showKey.value = false;
    manualModelId.value = '';
    discovered.value = [];
    expanded.value = new Set();
    jsonOpen.value = false;
    jsonText.value = '';
  },
  { immediate: true }
);

function handleFocus(event: FocusEvent) {
  const target = event.target as HTMLElement | null;
  target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}k`;
  return String(value);
}

function modelSummary(model: NativeModel): string {
  const parts: string[] = [];
  if (model.name && model.name !== model.id) parts.push(model.id);
  if (typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow)) {
    parts.push(`上下文 ${formatCompactTokens(model.contextWindow)}`);
  }
  if (typeof model.maxTokens === 'number' && Number.isFinite(model.maxTokens)) {
    parts.push(`输出 ${formatCompactTokens(model.maxTokens)}`);
  }
  if (model.reasoning === true) parts.push('思考');
  if (model.input?.includes('image')) parts.push('图片');
  return parts.join(' · ');
}

function toggleExpanded(model: NativeModel) {
  const next = new Set(expanded.value);
  if (next.has(model)) next.delete(model);
  else next.add(model);
  expanded.value = next;
}

function addManualModel() {
  const id = manualModelId.value.trim();
  if (!id) return;
  const existing = models.value.find(item => item.id === id);
  if (existing) {
    const next = new Set(expanded.value);
    next.add(existing);
    expanded.value = next;
    manualModelId.value = '';
    return;
  }
  const added: NativeModel = { id };
  config.value.models = [...models.value, added];
  const created = config.value.models.at(-1)!;
  const next = new Set(expanded.value);
  next.add(created);
  expanded.value = next;
  manualModelId.value = '';
}

function toggleDiscoveredModel(item: DiscoveredModel) {
  const existing = models.value.find(model => model.id === item.id);
  if (existing) {
    if (modelBusy(existing)) {
      emit('notice', `模型「${existing.name || existing.id}」正在生成内容，结束后再移除`);
      return;
    }
    removeModel(existing);
    return;
  }
  const created: NativeModel = item.name && item.name !== item.id ? { id: item.id, name: item.name } : { id: item.id };
  config.value.models = [...models.value, created];
}

function removeModel(model: NativeModel) {
  if (modelBusy(model)) {
    emit('notice', `模型「${model.name || model.id}」正在生成内容，结束后再移除`);
    return;
  }
  config.value.models = models.value.filter(item => item !== model);
  if (expanded.value.has(model)) {
    const next = new Set(expanded.value);
    next.delete(model);
    expanded.value = next;
  }
}

function setPositiveNumber(model: NativeModel, field: 'contextWindow' | 'maxTokens', event: Event) {
  const raw = (event.target as HTMLInputElement).value.trim();
  if (!raw) {
    model[field] = undefined;
    return;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed)) {
    model[field] = parsed;
  }
}

function setImageInput(model: NativeModel, enabled: boolean) {
  model.input = enabled ? ['text', 'image'] : ['text'];
}

function applyJson(submitting = false): boolean {
  try {
    const parsed: unknown = JSON.parse(jsonText.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      emit('notice', '高级配置必须为 JSON 对象');
      return false;
    }
    if ('apiKey' in parsed) {
      emit('notice', 'API 密钥请在上方密钥栏填写，不要写入 JSON');
      return false;
    }
    const before = to.value;
    config.value = parsed as NativeProvider;
    finishAddress();
    if (submitting && before !== to.value) {
      emit('notice', '高级配置更改了服务地址，请核对上方密钥和请求头后再操作。');
      return false;
    }
    expanded.value = new Set();
    emit('notice', '');
    return true;
  } catch (error) {
    emit('notice', `JSON 格式错误：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function toggleJson() {
  if (!jsonOpen.value) {
    jsonText.value = JSON.stringify(config.value, null, 2);
    jsonOpen.value = true;
    emit('notice', '');
    return;
  }
  if (!applyJson()) return;
  jsonOpen.value = false;
}

async function fetchModels() {
  if (jsonOpen.value && !applyJson(true)) return;
  const trimmedUrl = (config.value.baseUrl ?? '').trim();
  if (!trimmedUrl) {
    emit('notice', '请先填写 API 地址（Base URL）');
    return;
  }
  discovering.value = true;
  emit('notice', '');
  try {
    discovered.value = await getHost().agent.request('discoverModels', {
      ...(props.provider ? { id: props.provider.id } : {}),
      api: config.value.api ?? 'openai-completions',
      baseUrl: trimmedUrl,
      ...(config.value.headers ? { headers: plain(config.value.headers) } : {}),
      ...credentials()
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
  if (jsonOpen.value && !applyJson(true)) return;

  const id = providerId.value.trim();
  if (!id) {
    emit('notice', '请填写供应商名称 / ID');
    return;
  }

  const normalized = plain(config.value);
  const trimmedUrl = (normalized.baseUrl ?? '').trim();
  if (trimmedUrl) normalized.baseUrl = trimmedUrl;
  else delete normalized.baseUrl;

  if (normalized.models) {
    const seen = new Set<string>();
    for (const model of normalized.models) {
      model.id = (model.id ?? '').trim();
      if (!model.id) {
        emit('notice', '模型 ID 不能为空');
        return;
      }
      if (seen.has(model.id)) {
        emit('notice', `模型 ID 重复：${model.id}`);
        return;
      }
      seen.add(model.id);

      if (model.name !== undefined) {
        const trimmedName = model.name.trim();
        if (trimmedName) model.name = trimmedName;
        else delete model.name;
      }
      if (model.contextWindow !== undefined && (!Number.isInteger(model.contextWindow) || model.contextWindow < 1)) {
        emit('notice', `模型「${model.name || model.id}」的上下文长度必须是正整数`);
        return;
      }
      if (model.maxTokens !== undefined && (!Number.isInteger(model.maxTokens) || model.maxTokens < 1)) {
        emit('notice', `模型「${model.name || model.id}」的最大输出长度必须是正整数`);
        return;
      }
    }
  }

  emit('save', { id, config: normalized, ...credentials() });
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
        <select
          class="m-input"
          :value="config.api ?? 'openai-completions'"
          @change="config.api = ($event.target as HTMLSelectElement).value"
          @focus="handleFocus"
        >
          <option v-if="config.api && !APIS.some(item => item.value === config.api)" :value="config.api">
            {{ config.api }}
          </option>
          <option v-for="item in APIS" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
      </label>

      <label class="field">
        <span class="field-label">API 地址（Base URL）</span>
        <input
          :value="config.baseUrl ?? ''"
          type="url"
          class="m-input"
          placeholder="https://api.openai.com/v1"
          autocapitalize="off"
          spellcheck="false"
          @blur="finishAddress"
          @input="config.baseUrl = ($event.target as HTMLInputElement).value || undefined"
          @focus="handleFocus"
        />
      </label>

      <label class="field">
        <span class="field-label">API 密钥</span>
        <div class="key-row">
          <input
            :value="apiKey"
            @input="setKey(($event.target as HTMLInputElement).value)"
            class="m-input key-input"
            :type="showKey ? 'text' : 'password'"
            :placeholder="provider?.hasApiKey && !changed && !clearKey ? '已保存密钥，留空则保持不变' : '输入 API Key'"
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
      <p v-if="keyCleared" role="status" class="hint-text">服务地址已更换，已清空刚才填写的密钥。</p>
      <p v-if="provider?.nativeCredential" class="hint-text">
        此供应商优先使用 pi 原生凭据。清除上方密钥不会退出原生登录。更换服务请使用新供应商标识。
      </p>
      <label v-if="provider?.hasApiKey && !changed && !apiKey" class="toggle-item">
        <input
          v-model="clearKey"
          type="checkbox"
          class="toggle-checkbox"
          aria-label="清除已保存的 API 密钥"
        />清除已保存的 API 密钥
      </label>
      <template v-if="changed && !provider?.nativeCredential && (provider?.hasApiKey || headerNames.length)">
        <p class="hint-text break-all">
          服务从 {{ from ?? '未知地址' }} 改为 {{ to ?? '未确定地址' }}。未选择的旧密钥和请求头不会发送，保存后会移除。
        </p>
        <template v-if="from && to">
          <label v-if="provider?.hasApiKey && !apiKey" class="toggle-item">
            <input
              v-model="reuseKey"
              type="checkbox"
              class="toggle-checkbox"
              aria-label="继续使用原密钥"
            />继续使用原密钥
          </label>
          <label v-for="name in headerNames" :key="name" class="toggle-item break-all">
            <input
              v-model="reuseHeaders"
              type="checkbox"
              class="toggle-checkbox"
              :aria-label="`沿用请求头 ${name}`"
              :value="name"
            />沿用请求头 {{ name }}
          </label>
        </template>
      </template>
    </div>

    <div class="m-card form-card">
      <div class="section-head">
        <span class="section-title">模型列表（{{ models.length }}）</span>
        <button type="button" class="m-chip-btn" :disabled="discovering" @click="fetchModels">
          {{ discovering ? '获取中…' : '自动获取模型' }}
        </button>
      </div>

      <p v-if="models.length === 0" class="hint-text">还没有模型。可自动获取模型，或手动输入模型 ID 添加并配置参数。</p>

      <div v-else class="model-list">
        <div v-for="(model, index) in models" :key="index" class="model-card">
          <button type="button" class="model-head" :aria-expanded="expanded.has(model)" @click="toggleExpanded(model)">
            <span class="model-head-main">
              <span class="model-title">{{ model.name || model.id || '新模型' }}</span>
              <span v-if="modelSummary(model)" class="model-sub">{{ modelSummary(model) }}</span>
            </span>
            <span
              :class="expanded.has(model) ? 'i-mingcute-up-line' : 'i-mingcute-down-line'"
              class="size-4 model-chevron"
              aria-hidden="true"
            />
          </button>

          <div v-if="expanded.has(model)" class="model-body">
            <label class="field">
              <span class="field-label">模型 ID</span>
              <input
                v-model="model.id"
                type="text"
                class="m-input"
                :disabled="modelBusy(model)"
                placeholder="例如 gpt-4.1、deepseek-reasoner"
                autocapitalize="off"
                spellcheck="false"
                @focus="handleFocus"
              />
            </label>

            <label class="field">
              <span class="field-label">显示名称</span>
              <input
                :value="model.name ?? ''"
                type="text"
                class="m-input"
                placeholder="默认使用模型 ID"
                @input="model.name = ($event.target as HTMLInputElement).value || undefined"
                @focus="handleFocus"
              />
            </label>

            <div class="number-pair">
              <label class="field">
                <span class="field-label">上下文长度</span>
                <input
                  :value="model.contextWindow ?? ''"
                  type="number"
                  inputmode="numeric"
                  min="1"
                  step="1"
                  class="m-input"
                  placeholder="默认"
                  @input="setPositiveNumber(model, 'contextWindow', $event)"
                  @focus="handleFocus"
                />
              </label>

              <label class="field">
                <span class="field-label">最大输出长度</span>
                <input
                  :value="model.maxTokens ?? ''"
                  type="number"
                  inputmode="numeric"
                  min="1"
                  step="1"
                  class="m-input"
                  placeholder="默认"
                  @input="setPositiveNumber(model, 'maxTokens', $event)"
                  @focus="handleFocus"
                />
              </label>
            </div>

            <div class="toggle-grid">
              <label class="toggle-item">
                <input
                  type="checkbox"
                  class="toggle-checkbox"
                  :checked="model.reasoning === true"
                  @change="model.reasoning = ($event.target as HTMLInputElement).checked"
                />
                <span>支持思考</span>
              </label>

              <label class="toggle-item">
                <input
                  type="checkbox"
                  class="toggle-checkbox"
                  :checked="model.input?.includes('image') === true"
                  @change="setImageInput(model, ($event.target as HTMLInputElement).checked)"
                />
                <span>支持图片输入</span>
              </label>
            </div>

            <div class="model-actions">
              <span v-if="modelBusy(model)" class="busy-note">正在生成内容，结束后再移除</span>
              <button
                type="button"
                class="remove-model-btn"
                :disabled="modelBusy(model)"
                :aria-label="`移除模型 ${model.name || model.id}`"
                @click="removeModel(model)"
              >
                <span class="i-mingcute-delete-2-line size-4" aria-hidden="true" />
                <span>移除模型</span>
              </button>
            </div>
          </div>
        </div>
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
        <div class="field-label">点选要启用的模型（添加后可点开设置参数）：</div>
        <button
          v-for="item in discovered"
          :key="item.id"
          type="button"
          class="discovered-row"
          :class="{ 'is-selected': models.some(model => model.id === item.id) }"
          @click="toggleDiscoveredModel(item)"
        >
          <span class="discovered-name">{{ item.name || item.id }}</span>
          <span
            v-if="models.some(model => model.id === item.id)"
            class="i-mingcute-check-line size-4 check-icon"
            aria-hidden="true"
          />
        </button>
      </div>
    </div>

    <div class="m-card form-card">
      <button type="button" class="json-toggle" :aria-expanded="jsonOpen" @click="toggleJson">
        <span class="i-mingcute-code-line size-5 json-icon" aria-hidden="true" />
        <span class="json-head-main">
          <span class="section-title">高级配置（JSON）</span>
          <span class="json-sub">请求头、接口兼容性（compat）等原生字段；密钥仅在上方填写</span>
        </span>
        <span
          :class="jsonOpen ? 'i-mingcute-up-line' : 'i-mingcute-down-line'"
          class="size-4 model-chevron"
          aria-hidden="true"
        />
      </button>

      <div v-if="jsonOpen" class="json-panel">
        <textarea
          v-model="jsonText"
          class="m-input json-textarea"
          aria-label="高级配置 JSON"
          rows="12"
          spellcheck="false"
          autocapitalize="off"
          @focus="handleFocus"
        />
        <p class="hint-text">收起或点击右上角“保存”时解析并应用到当前配置。</p>
      </div>
    </div>

    <button
      v-if="provider"
      type="button"
      class="m-danger-btn delete-provider-btn"
      :disabled="providerBusy"
      @click="deleteConfirmOpen = true"
    >
      {{ providerBusy ? '有模型正在生成内容，暂不可删除' : '删除此供应商' }}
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

.hint-text {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 1.5;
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

.model-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.model-card {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background: var(--surface);
  overflow: hidden;
}

.model-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 52px;
  width: 100%;
  padding: 8px 12px;
  border: 0;
  background: transparent;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;

  &:active {
    background: var(--surface-hover);
  }
}

.model-head-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.model-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 500;
}

.model-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted-foreground);
  font-size: 12px;
}

.model-chevron {
  flex-shrink: 0;
  color: var(--muted-foreground);
}

.model-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface-elevated);
}

.number-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
}

.toggle-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
}

.toggle-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: var(--foreground);
  font-size: 13px;
  cursor: pointer;
}

.toggle-checkbox {
  width: 18px;
  height: 18px;
  accent-color: var(--primary-solid);
  flex-shrink: 0;
}

.model-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 2px;
}

.busy-note {
  margin-right: auto;
  color: var(--muted-foreground);
  font-size: 12px;
}

.remove-model-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 36px;
  padding: 0 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--destructive-background-foreground);
  font-size: 13px;
  cursor: pointer;

  &:active {
    background: var(--destructive-background);
  }

  &:disabled {
    opacity: 0.45;
    cursor: default;
  }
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

.json-toggle {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--foreground);
  text-align: left;
  cursor: pointer;
}

.json-icon {
  flex-shrink: 0;
  color: var(--primary-solid);
}

.json-head-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.json-sub {
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 1.4;
}

.json-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.json-textarea {
  min-height: 220px;
  padding: 10px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
}

.delete-provider-btn {
  width: 100%;
}
</style>

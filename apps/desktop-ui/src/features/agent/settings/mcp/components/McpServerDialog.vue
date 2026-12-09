<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { McpConfigScope, McpExposureView, McpServerFormConfig } from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import { AppCollapsible } from '@/components/AppCollapsible';
import { AppDialog } from '@/components/AppDialog';
import { AppForm } from '@/components/AppForm';
import { AppInput } from '@/components/AppInput';
import { AppNotice } from '@/components/AppNotice';
import { AppNumberInput } from '@/components/AppNumberInput';
import { AppScrollArea } from '@/components/AppScrollArea';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { AppSwitch } from '@/components/AppSwitch';
import { AppTooltip } from '@/components/AppTooltip';

import { MCP_EXPOSURE_OPTIONS } from '../model/constants';
import {
  buildMcpFormConfig,
  createArgRow,
  createEmptyMcpDraft,
  createKvRow,
  draftFromMcpConfig,
  draftHasAdvancedFields,
  hasConnectionIdentityChanged,
  type McpServerFormDraft,
  splitCommandLine
} from '../model/form-draft';
import McpSecretKeyValueList from './McpSecretKeyValueList.vue';

const props = defineProps<{
  open: boolean;
  mode: 'create' | 'edit';
  scope: McpConfigScope;
  scopeLabel: string;
  initialName?: string;
  initialConfig?: McpServerFormConfig;
  /** 作品层新建时用于提示是否会覆盖全局同名服务。 */
  globalServerNames?: readonly string[];
  busy: boolean;
  submitError: string;
}>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  submit: [payload: { name: string; config: McpServerFormConfig }];
}>();

const draft = ref<McpServerFormDraft>(createEmptyMcpDraft());
const advancedOpen = ref(false);
const localError = ref('');
const splitNotice = ref('');

function resetFromProps() {
  draft.value = props.initialConfig
    ? draftFromMcpConfig(props.initialName ?? '', props.initialConfig)
    : createEmptyMcpDraft({ name: props.initialName ?? '' });
  advancedOpen.value = draftHasAdvancedFields(draft.value);
  localError.value = '';
  splitNotice.value = '';
}

watch(
  () => [props.open, props.mode, props.initialName, props.initialConfig] as const,
  ([isOpen]) => {
    if (isOpen) resetFromProps();
  },
  { immediate: true }
);

const title = computed(() =>
  props.mode === 'edit'
    ? `编辑 MCP 服务“${props.initialName ?? draft.value.name}”`
    : `添加 MCP 服务（${props.scopeLabel}）`
);

const description = computed(() =>
  props.mode === 'edit'
    ? `保存后立即写入${props.scopeLabel}配置并刷新连接；未在表单中展示的高级原生字段会原样保留。`
    : '填写本机程序命令或远程服务地址。保存后会写入 mcp.json 并立即尝试连接。'
);

const willOverrideGlobal = computed(() => {
  if (props.mode !== 'create' || props.scope !== 'work') return false;
  const trimmed = draft.value.name.trim();
  return Boolean(trimmed && props.globalServerNames?.includes(trimmed));
});

const identityChanged = computed(() => {
  if (props.mode !== 'edit' || !props.initialConfig) return false;
  return hasConnectionIdentityChanged(props.initialConfig, draft.value);
});

const displayError = computed(() => localError.value || props.submitError);

function setTransport(transport: 'stdio' | 'http') {
  draft.value.transport = transport;
  localError.value = '';
  splitNotice.value = '';
}

function handleCommandPaste(event: ClipboardEvent) {
  if (draft.value.args.some(item => item.value.length > 0)) return;
  const text = event.clipboardData?.getData('text');
  if (!text) return;
  const parsed = splitCommandLine(text);
  if (!parsed) return;
  event.preventDefault();
  draft.value.command = parsed.command;
  draft.value.args = parsed.args.map(item => createArgRow(item));
  splitNotice.value = `已将粘贴的命令行拆分为启动命令与 ${parsed.args.length} 项参数。`;
}

function addArg() {
  draft.value.args.push(createArgRow());
}

function removeArg(id: number) {
  draft.value.args = draft.value.args.filter(item => item.id !== id);
}

function addEnvRow() {
  draft.value.env.push(createKvRow());
}

function removeEnvRow(id: number) {
  draft.value.env = draft.value.env.filter(item => item.id !== id);
}

function addHeaderRow() {
  draft.value.headers.push(createKvRow());
}

function removeHeaderRow(id: number) {
  draft.value.headers = draft.value.headers.filter(item => item.id !== id);
}

function selectExposure(value: string) {
  draft.value.exposure = value as McpExposureView;
}

function handleSubmit() {
  localError.value = '';
  const result = buildMcpFormConfig(draft.value);
  if (!result.ok) {
    localError.value = result.error;
    return;
  }
  emit('submit', { name: result.name, config: result.config });
}
</script>

<template>
  <AppDialog
    :open="open"
    :title="title"
    :description="description"
    content-size="lg"
    content-class="mcp-server-dialog"
    @update:open="emit('update:open', $event)"
  >
    <AppForm class="mcp-dialog-form" :disabled="busy" @submit="handleSubmit">
      <AppScrollArea class="mcp-dialog-scroll" viewport-class="mcp-dialog-body">
        <div class="agent-form mcp-dialog-fields">
          <AppNotice v-if="displayError" tone="error">
            <span class="mcp-dialog-error-text">{{ displayError }}</span>
          </AppNotice>

          <div class="mcp-form-top">
            <label class="mcp-field">
              <span class="mcp-field-label">服务名称</span>
              <AppInput
                v-model="draft.name"
                :readonly="mode === 'edit'"
                :autofocus="mode === 'create'"
                autocomplete="off"
                placeholder="例如 filesystem、notion"
                aria-label="服务名称"
              />
              <span v-if="mode === 'edit'" class="mcp-field-hint">服务名称创建后不可修改，如需更名请删除后新建。</span>
              <span v-else class="mcp-field-hint">仅支持字母、数字、下划线与连字符。</span>
            </label>

            <div class="mcp-field">
              <span class="mcp-field-label">连接方式</span>
              <div class="mcp-transport-group" role="radiogroup" aria-label="连接方式">
                <button
                  type="button"
                  role="radio"
                  class="mcp-transport-option"
                  :aria-checked="draft.transport === 'stdio'"
                  :disabled="busy"
                  @click="setTransport('stdio')"
                >
                  本地程序（stdio）
                </button>
                <button
                  type="button"
                  role="radio"
                  class="mcp-transport-option"
                  :aria-checked="draft.transport === 'http'"
                  :disabled="busy"
                  @click="setTransport('http')"
                >
                  远程服务（HTTP）
                </button>
              </div>
            </div>
          </div>

          <AppNotice v-if="willOverrideGlobal" tone="info">
            全局配置中已存在同名服务“{{ draft.name.trim() }}”，保存后将在当前作品中创建独立配置并覆盖全局项。
          </AppNotice>

          <template v-if="draft.transport === 'stdio'">
            <label class="mcp-field">
              <span class="mcp-field-label">启动命令</span>
              <AppInput
                v-model="draft.command"
                :autofocus="mode === 'edit'"
                autocomplete="off"
                placeholder="例如 npx、uvx、node（可直接粘贴整条命令）"
                aria-label="启动命令"
                @paste="handleCommandPaste"
              />
              <span v-if="splitNotice" class="mcp-field-hint is-accent">{{ splitNotice }}</span>
              <span v-else class="mcp-field-hint">可执行文件名或路径；直接粘贴完整命令行会自动拆出下方参数。</span>
            </label>

            <div class="mcp-list-field">
              <div class="mcp-list-header">
                <span class="mcp-field-label">启动参数（args）</span>
                <AppButton type="button" size="sm" variant="ghost" @click="addArg">
                  <span class="i-mingcute-add-line size-4" aria-hidden="true" />
                  <span>添加参数</span>
                </AppButton>
              </div>
              <p v-if="!draft.args.length" class="mcp-field-hint">
                每行对应一个参数，路径中的空格和反斜杠可直接填写，无需手动转义。
              </p>
              <div v-else class="mcp-rows">
                <div v-for="(arg, index) in draft.args" :key="arg.id" class="mcp-arg-row">
                  <AppInput
                    v-model="arg.value"
                    autocomplete="off"
                    :placeholder="`参数 ${index + 1}`"
                    :aria-label="`启动参数 ${index + 1}`"
                  />
                  <AppTooltip text="删除参数">
                    <AppButton
                      type="button"
                      icon
                      size="sm"
                      variant="ghost"
                      :aria-label="`删除启动参数 ${index + 1}`"
                      @click="removeArg(arg.id)"
                    >
                      <span class="i-mingcute-delete-2-line size-4" aria-hidden="true" />
                    </AppButton>
                  </AppTooltip>
                </div>
              </div>
            </div>

            <McpSecretKeyValueList
              :rows="draft.env"
              title="环境变量（env）"
              hint="直接填写字面值，不支持 ${VAR} 占位符或以 ! 开头的命令。"
              add-label="添加变量"
              item-label="环境变量"
              key-placeholder="变量名，如 API_KEY"
              value-placeholder="变量值"
              @add="addEnvRow"
              @remove="removeEnvRow"
            />
          </template>

          <template v-else>
            <label class="mcp-field">
              <span class="mcp-field-label">服务地址（URL）</span>
              <AppInput
                v-model="draft.url"
                type="url"
                :autofocus="mode === 'edit'"
                autocomplete="off"
                placeholder="https://example.com/mcp"
                aria-label="服务地址"
              />
              <span class="mcp-field-hint">
                未在下方请求头中填写 Authorization 时，保存后可点击列表中的“登录”通过浏览器完成 OAuth 认证。
              </span>
            </label>

            <McpSecretKeyValueList
              :rows="draft.headers"
              title="请求头（headers）"
              hint="直接填写字面值（例如 Authorization: Bearer …），不支持 ${VAR} 占位符。"
              add-label="添加请求头"
              item-label="请求头"
              key-placeholder="名称，如 Authorization"
              value-placeholder="请求头值"
              @add="addHeaderRow"
              @remove="removeHeaderRow"
            />
          </template>

          <div class="agent-form-pair">
            <label class="mcp-field">
              <span class="mcp-field-label">说明（可选）</span>
              <AppInput
                v-model="draft.description"
                autocomplete="off"
                placeholder="简短描述这台服务的用途"
                aria-label="服务说明"
              />
            </label>

            <label class="mcp-field">
              <span class="mcp-field-label">暴露方式</span>
              <AppSelect
                :model-value="draft.exposure"
                aria-label="表单暴露方式"
                @update:model-value="selectExposure($event as string)"
              >
                <AppSelectItem v-if="draft.exposure === 'hidden'" value="hidden">不提供给助手</AppSelectItem>
                <AppSelectItem v-for="item in MCP_EXPOSURE_OPTIONS" :key="item.value" :value="item.value">{{
                  item.label
                }}</AppSelectItem>
              </AppSelect>
            </label>
          </div>

          <div class="mcp-enable-row">
            <div class="mcp-enable-text">
              <span class="mcp-field-label">启用服务</span>
              <span class="mcp-field-hint">关闭后仅保留配置，不启动或连接底层服务。</span>
            </div>
            <AppSwitch v-model="draft.enabled" aria-label="保存后启用服务" />
          </div>

          <AppCollapsible
            v-model="advancedOpen"
            variant="plain"
            title="高级设置"
            :description="
              draft.transport === 'stdio' ? '工作目录与请求超时' : '请求超时与自定义 OAuth 客户端（多数服务无需填写）'
            "
            class="mcp-advanced"
          >
            <div class="agent-form">
              <div class="agent-form-pair">
                <label v-if="draft.transport === 'stdio'" class="mcp-field">
                  <span class="mcp-field-label">工作目录（cwd）</span>
                  <AppInput
                    v-model="draft.cwd"
                    autocomplete="off"
                    :placeholder="scope === 'work' ? '默认使用当前作品文件目录' : '默认使用应用空目录'"
                    aria-label="工作目录"
                  />
                </label>

                <label class="mcp-field">
                  <span class="mcp-field-label">请求超时（秒）</span>
                  <AppNumberInput v-model="draft.timeout" :min="1" placeholder="默认 60" aria-label="请求超时秒数" />
                </label>
              </div>

              <template v-if="draft.transport === 'http'">
                <div class="agent-form-pair">
                  <label class="mcp-field">
                    <span class="mcp-field-label">OAuth Client ID</span>
                    <AppInput
                      v-model="draft.oauthClientId"
                      autocomplete="off"
                      placeholder="留空时自动尝试动态注册"
                      aria-label="OAuth Client ID"
                    />
                  </label>

                  <label class="mcp-field">
                    <span class="mcp-field-label">OAuth Client Secret</span>
                    <AppInput
                      v-model="draft.oauthClientSecret"
                      :type="draft.oauthClientSecretRevealed ? 'text' : 'password'"
                      autocomplete="new-password"
                      placeholder="可选，填字面值"
                      aria-label="OAuth Client Secret"
                    >
                      <template #suffix>
                        <AppTooltip :text="draft.oauthClientSecretRevealed ? '隐藏密钥' : '显示密钥'">
                          <button
                            type="button"
                            class="mcp-secret-toggle"
                            :aria-label="
                              draft.oauthClientSecretRevealed ? '隐藏 OAuth Client Secret' : '显示 OAuth Client Secret'
                            "
                            :aria-pressed="draft.oauthClientSecretRevealed"
                            @click="draft.oauthClientSecretRevealed = !draft.oauthClientSecretRevealed"
                          >
                            <span
                              :class="
                                draft.oauthClientSecretRevealed ? 'i-mingcute-eye-close-line' : 'i-mingcute-eye-2-line'
                              "
                              class="size-4"
                              aria-hidden="true"
                            />
                          </button>
                        </AppTooltip>
                      </template>
                    </AppInput>
                  </label>
                </div>

                <label class="mcp-field">
                  <span class="mcp-field-label">OAuth Scope</span>
                  <AppInput
                    v-model="draft.oauthScope"
                    autocomplete="off"
                    placeholder="可选，多个权限用空格分隔"
                    aria-label="OAuth Scope"
                  />
                </label>
              </template>
            </div>
          </AppCollapsible>

          <AppNotice v-if="identityChanged" tone="warning">
            修改连接目标后，将立即断开当前连接，已记住的工具授权需要重新确认。
          </AppNotice>
        </div>
      </AppScrollArea>

      <footer class="mcp-dialog-footer">
        <AppButton type="button" size="sm" variant="ghost" :disabled="busy" @click="emit('update:open', false)">
          取消
        </AppButton>
        <AppButton type="submit" size="sm" variant="primary" :disabled="busy">
          {{ busy ? '正在保存…' : draft.enabled ? '保存并连接' : '保存' }}
        </AppButton>
      </footer>
    </AppForm>
  </AppDialog>
</template>

<style lang="scss">
.mcp-server-dialog {
  width: min(40rem, calc(100vw - 3rem));
  max-height: min(46rem, calc(100vh - 4rem));
}
</style>

<style scoped lang="scss">
.mcp-dialog-form {
  @apply flex min-h-0 flex-1 flex-col;
}

.mcp-dialog-scroll {
  @apply -mx-4 min-h-0 flex-1;
}

:deep(.mcp-dialog-body) {
  @apply px-4 py-3;
}

.mcp-dialog-fields {
  @apply gap-3.5;
}

.mcp-dialog-error-text {
  white-space: pre-line;
}

.mcp-form-top {
  @apply grid grid-cols-1 gap-3 sm:grid-cols-2;
}

.mcp-field {
  @apply flex min-w-0 flex-col gap-1.5;
}

.mcp-field-label {
  @apply font-medium;
  color: var(--foreground);
  font-size: var(--ui-font-size);
}

.mcp-field-hint {
  @apply m-0 text-xs leading-5;
  color: var(--muted-foreground);
}

.mcp-field-hint.is-accent {
  color: var(--primary-solid);
}

.mcp-transport-group {
  @apply grid grid-cols-2 gap-1 border p-0.5;
  background: var(--surface-muted);
  border-color: var(--border-subtle);
  border-radius: var(--radius-control);
}

.mcp-transport-option {
  @apply border border-transparent px-2.5 py-1.5 text-center font-medium outline-none transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-60;
  background: transparent;
  border-radius: var(--radius-control-sm);
  color: var(--muted-foreground);
  font-size: var(--ui-font-size);
  min-height: 28px;
}

.mcp-transport-option:hover:not(:disabled) {
  color: var(--foreground);
}

.mcp-transport-option[aria-checked='true'] {
  background: var(--surface-elevated);
  border-color: var(--border);
  color: var(--foreground);
}

.mcp-transport-option:focus-visible {
  box-shadow: var(--input-focus-shadow);
}

.mcp-list-field {
  @apply flex flex-col gap-2;
}

.mcp-list-header {
  @apply flex items-center justify-between gap-2;
}

.mcp-rows {
  @apply flex flex-col gap-2;
}

.mcp-arg-row {
  @apply grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5;
}

.mcp-secret-toggle {
  @apply flex-center size-6 border-0 bg-transparent p-0 outline-none transition-colors duration-150;
  border-radius: var(--radius-control-sm);
  color: var(--muted-foreground);
  cursor: pointer;
}

.mcp-secret-toggle:hover {
  background: var(--surface-hover);
  color: var(--foreground);
}

.mcp-secret-toggle:focus-visible {
  box-shadow: var(--input-focus-shadow);
}

.mcp-enable-row {
  @apply flex items-center justify-between gap-3 border-t pt-3;
  border-color: var(--border-subtle);
}

.mcp-enable-text {
  @apply flex min-w-0 flex-col gap-0.5;
}

.mcp-advanced {
  @apply border-t pt-1;
  border-color: var(--border-subtle);
}

.mcp-dialog-footer {
  @apply -mx-4 -mb-4 mt-2 flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3;
  border-color: var(--border-subtle);
}
</style>

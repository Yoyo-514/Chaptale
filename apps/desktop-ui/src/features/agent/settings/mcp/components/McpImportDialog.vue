<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { McpServerFormConfig } from '@chaptale/agent-host/protocol';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppDialog } from '@/components/AppDialog';
import { AppNotice } from '@/components/AppNotice';
import { AppScrollArea } from '@/components/AppScrollArea';
import { AppTextarea } from '@/components/AppTextarea';

import { type ParsedImportServer, parseMcpImportJson } from '../model/json-import';

const props = defineProps<{
  open: boolean;
  scopeLabel: string;
  existingNames: ReadonlySet<string>;
  busy: boolean;
  submitError: string;
}>();

const emit = defineEmits<{
  'update:open': [open: boolean];
  'fill-form': [payload: { name: string; config: McpServerFormConfig }];
  'import-servers': [servers: ParsedImportServer[]];
}>();

const rawJson = ref('');

watch(
  () => props.open,
  isOpen => {
    if (isOpen) rawJson.value = '';
  }
);

const parsed = computed(() => (rawJson.value.trim() ? parseMcpImportJson(rawJson.value) : null));

const singleCandidate = computed<{ name: string; config: McpServerFormConfig } | null>(() => {
  if (!parsed.value || !parsed.value.ok) return null;
  if (parsed.value.kind === 'single-unnamed') {
    return { name: '', config: parsed.value.server.formConfig };
  }
  if (parsed.value.servers.length === 1) {
    const first = parsed.value.servers[0]!;
    return { name: first.name, config: first.formConfig };
  }
  return null;
});

const namedServers = computed(() =>
  parsed.value && parsed.value.ok && parsed.value.kind === 'named' ? parsed.value.servers : []
);

const overwriteCount = computed(() => namedServers.value.filter(server => props.existingNames.has(server.name)).length);

function handleFillForm() {
  if (!singleCandidate.value) return;
  emit('fill-form', singleCandidate.value);
}

function handleImport() {
  if (!namedServers.value.length) return;
  emit('import-servers', namedServers.value);
}
</script>

<template>
  <AppDialog
    :open="open"
    :title="`从 JSON 导入 MCP 服务（${scopeLabel}）`"
    description="直接粘贴 MCP 文档中的配置片段，支持完整的 mcpServers 对象、多台服务映射或单台服务配置。"
    content-size="md"
    content-class="mcp-import-dialog"
    @update:open="emit('update:open', $event)"
  >
    <div class="mcp-import-body">
      <AppNotice v-if="submitError" tone="error">
        <span class="mcp-import-error-text">{{ submitError }}</span>
      </AppNotice>

      <AppTextarea
        v-model="rawJson"
        autofocus
        class="mcp-import-textarea"
        :rows="10"
        :disabled="busy"
        spellcheck="false"
        aria-label="粘贴 MCP 配置 JSON"
        placeholder='{&#10;  "mcpServers": {&#10;    "fetch": {&#10;      "command": "uvx",&#10;      "args": ["mcp-server-fetch"]&#10;    }&#10;  }&#10;}'
      />

      <AppNotice v-if="parsed && !parsed.ok" tone="warning">{{ parsed.error }}</AppNotice>

      <div v-else-if="parsed && parsed.ok" class="mcp-import-preview">
        <p v-if="parsed.kind === 'single-unnamed'" class="mcp-import-preview-title">
          已识别 1 台未命名服务，点击“填入表单编辑”补充服务名称后保存：
        </p>
        <p v-else class="mcp-import-preview-title">
          已识别 {{ namedServers.length }} 台服务<template v-if="overwriteCount > 0"
            >（其中 {{ overwriteCount }} 台将覆盖{{ scopeLabel }}中的同名配置）</template
          >：
        </p>

        <AppScrollArea class="mcp-import-preview-scroll">
          <ul class="mcp-import-list">
            <li v-if="parsed.kind === 'single-unnamed'" class="mcp-import-item">
              <div class="mcp-import-item-head">
                <span class="mcp-import-name">未命名服务</span>
                <AppBadge>{{ parsed.server.transport === 'stdio' ? '本地程序' : '远程服务' }}</AppBadge>
              </div>
              <code class="mcp-import-endpoint">{{ parsed.server.endpoint }}</code>
            </li>
            <li v-for="server in namedServers" :key="server.name" class="mcp-import-item">
              <div class="mcp-import-item-head">
                <span class="mcp-import-name">{{ server.name }}</span>
                <AppBadge>{{ server.transport === 'stdio' ? '本地程序' : '远程服务' }}</AppBadge>
                <AppBadge v-if="existingNames.has(server.name)">将覆盖已有</AppBadge>
              </div>
              <code class="mcp-import-endpoint">{{ server.endpoint }}</code>
            </li>
          </ul>
        </AppScrollArea>
      </div>
    </div>

    <footer class="mcp-import-footer">
      <AppButton type="button" size="sm" variant="ghost" :disabled="busy" @click="emit('update:open', false)">
        取消
      </AppButton>
      <AppButton
        v-if="singleCandidate"
        type="button"
        size="sm"
        :variant="namedServers.length ? 'outline' : 'primary'"
        :disabled="busy"
        @click="handleFillForm"
      >
        填入表单编辑
      </AppButton>
      <AppButton
        v-if="namedServers.length"
        type="button"
        size="sm"
        variant="primary"
        :disabled="busy"
        @click="handleImport"
      >
        {{ busy ? '正在导入…' : `导入 ${namedServers.length} 台服务` }}
      </AppButton>
    </footer>
  </AppDialog>
</template>

<style lang="scss">
.mcp-import-dialog {
  width: min(38rem, calc(100vw - 3rem));
  max-height: min(42rem, calc(100vh - 4rem));
}
</style>

<style scoped lang="scss">
.mcp-import-body {
  @apply flex min-h-0 flex-1 flex-col gap-3 pt-3;
}

.mcp-import-error-text {
  white-space: pre-line;
}

.mcp-import-textarea {
  @apply font-mono;
  tab-size: 2;
}

.mcp-import-preview {
  @apply flex min-h-0 flex-col gap-2;
}

.mcp-import-preview-title {
  @apply m-0 text-xs leading-5;
  color: var(--muted-foreground);
}

.mcp-import-preview-scroll {
  max-height: 11rem;
}

.mcp-import-list {
  @apply m-0 flex list-none flex-col gap-1.5 p-0;
}

.mcp-import-item {
  @apply flex flex-col gap-1 border px-2.5 py-2;
  background: var(--surface);
  border-color: var(--border-subtle);
  border-radius: var(--radius-control);
}

.mcp-import-item-head {
  @apply flex flex-wrap items-center gap-1.5;
}

.mcp-import-name {
  @apply font-medium;
  color: var(--foreground);
  font-size: var(--ui-font-size);
}

.mcp-import-endpoint {
  @apply font-mono text-xs;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}

.mcp-import-footer {
  @apply -mx-4 -mb-4 mt-3 flex shrink-0 items-center justify-end gap-2 border-t px-4 py-3;
  border-color: var(--border-subtle);
}
</style>

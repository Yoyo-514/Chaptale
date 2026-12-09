<script setup lang="ts">
import type { McpConfigScope } from '@chaptale/agent-host/protocol';

import { AppButton } from '@/components/AppButton';
import { AppCollapsible } from '@/components/AppCollapsible';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppEmptyState } from '@/components/AppEmptyState';
import { AppNotice } from '@/components/AppNotice';
import { AppTabs } from '@/components/AppTabs';
import { AppTextarea } from '@/components/AppTextarea';
import { SettingsList, SettingsSectionView as SettingsSection } from '@/features/settings';

import McpImportDialog from './components/McpImportDialog.vue';
import McpServerDialog from './components/McpServerDialog.vue';
import McpServerRow from './components/McpServerRow.vue';
import { useMcpSettings } from './useMcpSettings';

const {
  level,
  levels,
  currentScopeLabel,
  snapshot,
  file,
  fileErrors,
  draft,
  dirty,
  jsonOpen,
  busy,
  error,
  globalServerNames,
  currentLevelDefinedNames,
  form,
  importer,
  removal,
  setLevel,
  refresh,
  discardRawDraft,
  saveRawJson,
  openCreateDialog,
  openEditDialog,
  editInGlobal,
  openImportDialog,
  fillFormFromImport,
  submitServer,
  importServers,
  requestDelete,
  confirmDelete,
  resetWorkOverride,
  patchServer,
  runServerAction,
  signIn,
  submitRedirect
} = useMcpSettings();
</script>

<template>
  <SettingsSection
    title="MCP 服务"
    title-id="settings-mcp-title"
    description="连接外部工具服务。全局配置对所有作品和独立对话生效，作品配置只在这部作品里生效，同名时以作品为准。助手每次调用都要先经你同意。"
  >
    <template #actions>
      <AppButton type="button" size="sm" variant="primary" :disabled="busy || !snapshot" @click="openCreateDialog()">
        <span class="i-mingcute-add-line size-4" aria-hidden="true" />
        <span>添加服务</span>
      </AppButton>
      <AppButton type="button" size="sm" variant="outline" :disabled="busy || !snapshot" @click="openImportDialog">
        <span class="i-mingcute-file-import-line size-4" aria-hidden="true" />
        <span>从 JSON 导入</span>
      </AppButton>
      <AppButton type="button" size="sm" variant="ghost" :disabled="busy" @click="refresh">
        <span class="i-mingcute-refresh-2-line size-4" aria-hidden="true" />
        <span>刷新</span>
      </AppButton>
    </template>

    <AppTabs
      :model-value="level"
      :items="levels"
      label="MCP 配置层级"
      @update:model-value="setLevel($event as McpConfigScope)"
    >
      <div class="mcp-settings">
        <AppNotice v-if="error" tone="error">
          <span class="mcp-error-text">{{ error }}</span>
        </AppNotice>

        <AppNotice v-if="fileErrors.length" tone="warning">
          <div class="mcp-file-errors-block">
            <p class="mcp-file-errors-lead">当前层级的 mcp.json 存在配置错误，请在下方的原生配置文件中修复：</p>
            <ul class="mcp-file-errors">
              <li v-for="(item, index) in fileErrors" :key="index">{{ item }}</li>
            </ul>
          </div>
        </AppNotice>

        <section class="mcp-group" aria-label="MCP 服务列表">
          <header class="mcp-group-heading">
            <h4 class="mcp-group-title">服务</h4>
            <p class="mcp-group-hint">
              暴露方式决定助手怎么用这些工具：脚本内调用不占工具列表，按需搜索要先查找再调用，直接可见会一直列在助手面前。<template
                v-if="level === 'work'"
                >在这里启停或调整全局服务，只影响这部作品。</template
              >
            </p>
          </header>
          <SettingsList v-if="snapshot?.servers.length">
            <McpServerRow
              v-for="server in snapshot.servers"
              :key="`${server.definedIn}:${server.name}`"
              :server="server"
              :level="level"
              :busy="busy"
              @toggle="patchServer(server, { enabled: $event })"
              @expose="patchServer(server, { exposure: $event })"
              @reconnect="runServerAction('reconnectMcpServer', server)"
              @sign-in="signIn(server)"
              @submit-redirect="submitRedirect(server, $event)"
              @cancel-sign-in="runServerAction('cancelMcpSignIn', server)"
              @sign-out="runServerAction('signOutMcpServer', server)"
              @edit="openEditDialog(server)"
              @edit-global="editInGlobal(server)"
              @reset-override="resetWorkOverride(server)"
              @delete="requestDelete(server)"
            />
          </SettingsList>
          <AppEmptyState
            v-else-if="snapshot"
            title="还没有服务"
            description="点击上方“添加服务”填写表单，或“从 JSON 导入”粘贴 MCP 文档中的配置片段。"
          />
        </section>

        <AppCollapsible
          v-model="jsonOpen"
          variant="card"
          title="高级：原生配置文件（mcp.json）"
          :description="
            file
              ? `直接查看或编辑完整 JSON（toolExposure、protocol 等冷门字段可在此调整）。位置：${file}`
              : '直接查看或编辑完整 JSON（toolExposure、protocol 等冷门字段可在此调整）。'
          "
        >
          <section class="mcp-json-section" aria-label="MCP 配置文件">
            <AppTextarea
              v-model="draft"
              class="mcp-json"
              :rows="12"
              :disabled="!snapshot"
              spellcheck="false"
              aria-label="mcp.json 内容"
            />
            <div class="mcp-json-actions">
              <AppButton v-if="dirty" type="button" size="sm" variant="ghost" :disabled="busy" @click="discardRawDraft">
                放弃修改
              </AppButton>
              <AppButton type="button" size="sm" variant="primary" :disabled="busy || !dirty" @click="saveRawJson">
                保存并连接
              </AppButton>
            </div>
          </section>
        </AppCollapsible>
      </div>
    </AppTabs>

    <McpServerDialog
      :open="form.open"
      :mode="form.mode"
      :scope="level"
      :scope-label="currentScopeLabel"
      :initial-name="form.initialName"
      :initial-config="form.initialConfig"
      :global-server-names="globalServerNames"
      :busy="busy"
      :submit-error="form.error"
      @update:open="form.open = $event"
      @submit="submitServer"
    />

    <McpImportDialog
      :open="importer.open"
      :scope-label="currentScopeLabel"
      :existing-names="currentLevelDefinedNames"
      :busy="busy"
      :submit-error="importer.error"
      @update:open="importer.open = $event"
      @fill-form="fillFormFromImport"
      @import-servers="importServers"
    />

    <AppAlertDialog
      :open="removal.open"
      :title="removal.target ? `删除 MCP 服务“${removal.target.name}”？` : '删除 MCP 服务？'"
      description="删除后会立即断开连接，并清除该服务在本机保存的登录凭据。正在使用它的会话将无法继续调用其工具。"
      confirm-label="删除"
      @update:open="removal.open = $event"
      @confirm="confirmDelete"
    />
  </SettingsSection>
</template>

<style scoped lang="scss">
.mcp-settings {
  @apply flex flex-col gap-6 pt-4;
}

.mcp-error-text {
  white-space: pre-line;
}

.mcp-group {
  @apply flex flex-col gap-2.5;
}

.mcp-group-heading {
  @apply flex min-w-0 flex-col gap-0.5;
}

.mcp-group-title {
  @apply m-0 font-semibold;
  font-size: var(--ui-font-size);
}

.mcp-group-hint {
  @apply m-0 text-xs leading-5;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}

.mcp-file-errors-block {
  @apply flex flex-col gap-1;
}

.mcp-file-errors-lead {
  @apply m-0 font-medium;
}

.mcp-file-errors {
  @apply m-0 flex list-none flex-col gap-1 p-0;
}

.mcp-json-section {
  @apply flex flex-col gap-2.5;
}

.mcp-json {
  @apply font-mono;
  tab-size: 2;
}

.mcp-json-actions {
  @apply flex items-center justify-end gap-2;
}
</style>

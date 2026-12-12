<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import { AppButton } from '@/components/AppButton';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { useCreationStore } from '@/features/creation';
import { useSettingsStore } from '@/features/settings';
import { getDesktopApi, hasDesktopApi } from '@/utils/desktop-api';

import { useImageGenerationStore } from '../images/store';
import { useAgentStore } from '../store';
import InstructionsEditor from './InstructionsEditor.vue';

const agent = useAgentStore();
const images = useImageGenerationStore();
const settings = useSettingsStore();
const instructionKey = computed(() => {
  const selection = agent.composeInstructions;
  return typeof selection === 'string' ? `named:${selection}` : (selection?.preset ?? 'writer');
});
function chooseInstructions(key: string) {
  if (key === 'writer') agent.selectInstructions();
  else if (key === 'editor') agent.selectInstructions({ preset: 'editor' });
  else agent.selectInstructions(key.slice('named:'.length));
}
const creation = useCreationStore();
const editable = computed(
  () => agent.connected && !agent.creating && !agent.active?.readonly && !agent.active?.running
);
/** 归属作品决定会话的工作目录：作品文件目录，未归属时为空目录。 */
const workTitle = computed(() => {
  const workId = agent.owner(agent.active?.sessionId ?? null);
  if (workId === null) return '未归属作品';
  return creation.works.find(work => work.id === workId)?.title ?? '已删除的作品';
});
const sessionPermissions = computed(() => {
  const sessionId = agent.active?.sessionId;
  if (!sessionId || !agent.state) return [];
  return agent.state.settings.toolPermissions.filter(
    item => item.scope.kind === 'session' && item.scope.sessionId === sessionId
  );
});
/** 本会话 Agent 自动生图三态覆写：inherit 跟随全局 / enabled 允许 / disabled 禁止。 */
const imagePolicyValue = computed<'inherit' | 'enabled' | 'disabled'>(() => {
  const flag = agent.active?.imageGenerationEnabled;
  if (flag === true) return 'enabled';
  if (flag === false) return 'disabled';
  return 'inherit';
});
const inheritPolicyLabel = computed(() =>
  images.loaded ? `跟随全局（当前：${images.allowAgent ? '已开启' : '已关闭'}）` : '跟随全局设置'
);
function updateImagePolicy(value: string) {
  const next = value === 'enabled' ? true : value === 'disabled' ? false : null;
  void agent.setSessionImageGeneration(next);
}
onMounted(() => {
  if (agent.connected && !images.loaded && hasDesktopApi()) {
    void images.loadSettings();
  }
});
/** 授权列表默认收起，只占一行摘要，把高度留给指令。 */
const permissionsOpen = ref(false);
function revokePermission(id: string) {
  void agent.perform(() => getDesktopApi().agentHost.request('revokeToolPermission', { id }));
}
</script>

<template>
  <section class="agent-subpage agent-session-settings">
    <template v-if="!agent.active">
      <div class="agent-form agent-settings-scroll">
        <p class="agent-field-help">这些设置用于接下来开始的会话。</p>
        <label
          >使用的指令<AppSelect
            :model-value="instructionKey"
            aria-label="使用的指令"
            @update:model-value="chooseInstructions"
            ><AppSelectItem value="writer">创作搭档（默认）</AppSelectItem>
            <AppSelectItem value="editor">专业编辑</AppSelectItem>
            <AppSelectItem
              v-for="item in agent.state?.settings.namedInstructions"
              :key="item.name"
              :value="`named:${item.name}`"
              >{{ item.name }}（自定义）</AppSelectItem
            >
          </AppSelect></label
        >
        <AppButton type="button" size="sm" variant="ghost" class="self-start" @click="settings.openPanel('prompt')"
          >管理写作指令</AppButton
        >
      </div>
    </template>
    <template v-else>
      <InstructionsEditor
        :entries="agent.active.instructions"
        :disabled="!editable"
        layout="stacked"
        label="保存当前会话指令"
        @save="
          entries =>
            agent.perform(() => getDesktopApi().agentHost.request('instructions', { id: agent.activeId!, entries }))
        "
      >
        <template #lead>
          <div class="agent-session-summary">
            <span class="agent-session-work">
              <span class="i-mingcute-book-2-line size-4 shrink-0" aria-hidden="true" />
              <span class="agent-session-work-title">{{ workTitle }}</span>
            </span>
            <AppButton
              v-if="sessionPermissions.length"
              type="button"
              size="xs"
              variant="ghost"
              :aria-expanded="permissionsOpen"
              @click="permissionsOpen = !permissionsOpen"
            >
              已允许 {{ sessionPermissions.length }} 处
              <span
                class="i-mingcute-down-line agent-session-chevron size-3.5"
                :class="{ 'is-open': permissionsOpen }"
                aria-hidden="true"
              />
            </AppButton>
            <span v-else class="agent-session-none">未保存授权</span>
          </div>
          <ul
            v-if="permissionsOpen && sessionPermissions.length"
            class="agent-session-permissions"
            aria-label="本会话已保存的授权"
          >
            <li v-for="item in sessionPermissions" :key="item.id" class="agent-session-permission-item">
              <div class="agent-session-permission-copy">
                <template v-if="item.capability === 'fs_read'">
                  <span>{{ item.pathKind === 'file' ? '读取文件' : '读取目录' }}</span>
                  <code>{{ item.path }}</code>
                </template>
                <template v-else>
                  <span>{{ item.toolName ? '调用 MCP 工具' : '调用 MCP 服务的全部工具' }}</span>
                  <code>{{ item.toolName ? `${item.serverName} / ${item.toolName}` : item.serverName }}</code>
                </template>
              </div>
              <AppButton
                type="button"
                size="xs"
                variant="ghost"
                :disabled="!agent.connected"
                @click="revokePermission(item.id)"
                >撤销</AppButton
              >
            </li>
          </ul>
          <div class="agent-session-image-policy">
            <label class="agent-session-policy-field">
              <span>Agent 自动生图</span>
              <AppSelect
                :model-value="imagePolicyValue"
                :disabled="!editable"
                aria-label="本会话 Agent 自动生图"
                @update:model-value="updateImagePolicy"
              >
                <AppSelectItem value="inherit">{{ inheritPolicyLabel }}</AppSelectItem>
                <AppSelectItem value="enabled">本会话允许</AppSelectItem>
                <AppSelectItem value="disabled">本会话禁止</AppSelectItem>
              </AppSelect>
            </label>
            <AppButton type="button" size="xs" variant="ghost" @click="settings.openPanel('images')">
              图像设置
            </AppButton>
          </div>
          <p class="agent-field-help agent-session-scope">指令与生图覆写只作用于当前会话。</p>
        </template>
      </InstructionsEditor>
    </template>
  </section>
</template>

<style lang="scss">
.agent-session-settings {
  display: flex;
  height: 100%;
  min-height: 0;
  min-width: 0;
  flex-direction: column;
  overflow: hidden;
}
.agent-session-summary {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 6px 16px;
  font-size: var(--ui-font-size);
}
.agent-session-work {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}
.agent-session-work-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-session-none {
  flex-shrink: 0;
  padding-right: 4px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.agent-session-chevron {
  transition: transform var(--motion-duration) ease-out;
}
.agent-session-chevron.is-open {
  transform: rotate(180deg);
}
.agent-session-scope {
  flex-shrink: 0;
  margin: 0;
  padding: 0 16px 10px;
}
.agent-session-image-policy {
  display: flex;
  flex-shrink: 0;
  align-items: flex-end;
  gap: 8px;
  padding: 4px 16px 8px;
}
.agent-session-policy-field {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  font-size: var(--ui-caption-size);
  color: var(--muted-foreground);
}
.agent-session-permissions {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 6px;
  margin: 0 16px 8px;
  padding: 0;
  list-style: none;
}
.agent-session-permission-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface-acrylic-subtle);
}
.agent-session-permission-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  font-size: var(--ui-caption-size);
}
.agent-session-permission-copy > span {
  color: var(--muted-foreground);
}
.agent-session-permission-copy > code {
  color: var(--foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace;
  overflow-wrap: anywhere;
}
.agent-session-settings > .agent-settings-scroll {
  padding: 16px;
  overflow: auto;
}
</style>

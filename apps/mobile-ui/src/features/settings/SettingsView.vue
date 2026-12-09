<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import type { EditMode, ProviderSave, ProviderView } from '@chaptale/agent-host/protocol';
import type { Work } from '@chaptale/creation/contracts';

import { getHost, useBackHandler, usePrefsStore } from '@/platform';

import AppearancePage from './AppearancePage.vue';
import LogsPage from './LogsPage.vue';
import ProviderEditPage from './ProviderEditPage.vue';
import ProvidersPage from './ProvidersPage.vue';
import SettingsHome from './SettingsHome.vue';
import WorkPackagePage from './WorkPackagePage.vue';

type SubPage = 'home' | 'providers' | 'provider-edit' | 'appearance' | 'packages' | 'logs';

const props = withDefaults(
  defineProps<{
    initialPage?: 'home' | 'providers';
    works?: Work[];
    activeWorkId?: string | null;
    activeWorkDirty?: boolean;
    runningModels?: string[];
  }>(),
  {
    initialPage: 'home',
    works: () => [],
    activeWorkId: null,
    activeWorkDirty: false,
    runningModels: undefined
  }
);

const emit = defineEmits<{
  close: [];
  workImported: [payload: { work: Work; replaced: boolean }];
}>();

const prefs = usePrefsStore();

const page = ref<SubPage>(props.initialPage);
const providers = ref<ProviderView[]>([]);
const defaultMode = ref<EditMode>('review');
const stateRunningModels = ref<string[]>([]);
const editingProvider = ref<ProviderView | null>(null);
const savingProvider = ref(false);
const notice = ref('');
const editorRef = ref<InstanceType<typeof ProviderEditPage> | null>(null);

const effectiveRunningModels = computed(() => props.runningModels ?? stateRunningModels.value);

const title = computed(() => {
  switch (page.value) {
    case 'home':
      return '设置';
    case 'providers':
      return '模型与供应商';
    case 'provider-edit':
      return editingProvider.value?.id || '添加供应商';
    case 'appearance':
      return '外观与阅读';
    case 'packages':
      return '作品包导入与导出';
    default:
      return '本地运行日志';
  }
});

function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  notice.value = message;
  prefs.log(message);
}

async function load() {
  try {
    const [state, list] = await Promise.all([
      getHost().agent.request('state', undefined),
      getHost().agent.request('providers', undefined)
    ]);
    defaultMode.value = state.settings.defaultMode;
    stateRunningModels.value = state.sessions
      .filter(session => session.running && session.model)
      .map(session => `${session.model!.provider}/${session.model!.id}`);
    providers.value = list;
  } catch (error) {
    report(error);
  }
}

function goBack() {
  notice.value = '';
  if (page.value === 'provider-edit') {
    page.value = 'providers';
    return;
  }
  if (page.value !== 'home') {
    page.value = 'home';
    return;
  }
  emit('close');
}

useBackHandler(
  () => true,
  () => goBack()
);

function openProviderEdit(provider: ProviderView | null) {
  notice.value = '';
  editingProvider.value = provider;
  page.value = 'provider-edit';
}

async function handleSaveProvider(payload: ProviderSave) {
  if (savingProvider.value) return;
  savingProvider.value = true;
  notice.value = '';
  try {
    await getHost().agent.request('saveProvider', payload);
    providers.value = await getHost().agent.request('providers', undefined);
    prefs.log(`已保存供应商「${payload.id}」`);
    page.value = 'providers';
  } catch (error) {
    report(error);
  } finally {
    savingProvider.value = false;
  }
}

async function handleDeleteProvider(id: string) {
  notice.value = '';
  try {
    await getHost().agent.request('deleteProvider', { id });
    providers.value = await getHost().agent.request('providers', undefined);
    prefs.log(`已移除供应商「${id}」`);
    page.value = 'providers';
  } catch (error) {
    report(error);
  }
}

async function handleUpdateDefaultMode(mode: EditMode) {
  defaultMode.value = mode;
  notice.value = '';
  try {
    await getHost().agent.request('defaultMode', { mode });
  } catch (error) {
    report(error);
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="settings-page">
    <header class="m-topbar">
      <button type="button" class="m-icon-btn" aria-label="返回" @click="goBack">
        <span class="i-mingcute-left-line size-5" aria-hidden="true" />
      </button>

      <h1 class="bar-title">{{ title }}</h1>

      <button
        v-if="page === 'providers'"
        type="button"
        class="m-icon-btn"
        aria-label="添加供应商"
        @click="openProviderEdit(null)"
      >
        <span class="i-mingcute-add-line size-5" aria-hidden="true" />
      </button>

      <button
        v-else-if="page === 'provider-edit'"
        type="button"
        class="m-chip-btn is-primary"
        :disabled="savingProvider || !(editorRef?.canSave() ?? true)"
        @click="editorRef?.submit()"
      >
        {{ savingProvider ? '保存中' : '保存' }}
      </button>
    </header>

    <div v-if="notice" class="m-notice is-info" role="status">
      <span class="notice-text">{{ notice }}</span>
      <button type="button" class="banner-btn" @click="notice = ''">关闭</button>
    </div>

    <SettingsHome
      v-if="page === 'home'"
      :providers="providers"
      :default-mode="defaultMode"
      :work-count="works.length"
      @open-providers="page = 'providers'"
      @open-appearance="page = 'appearance'"
      @open-packages="page = 'packages'"
      @open-logs="page = 'logs'"
      @update-default-mode="handleUpdateDefaultMode"
    />

    <ProvidersPage
      v-else-if="page === 'providers'"
      :providers="providers"
      @add="openProviderEdit(null)"
      @edit="openProviderEdit"
    />

    <ProviderEditPage
      v-else-if="page === 'provider-edit'"
      ref="editorRef"
      :provider="editingProvider"
      :saving="savingProvider"
      :running-models="effectiveRunningModels"
      @save="handleSaveProvider"
      @delete="handleDeleteProvider"
      @notice="notice = $event"
    />

    <AppearancePage v-else-if="page === 'appearance'" />

    <WorkPackagePage
      v-else-if="page === 'packages'"
      :works="works"
      :active-work-id="activeWorkId"
      :active-work-dirty="activeWorkDirty"
      @notice="notice = $event"
      @imported="emit('workImported', $event)"
    />

    <LogsPage v-else />
  </section>
</template>

<style lang="scss" scoped>
.settings-page {
  display: flex;
  height: 100%;
  width: 100%;
  min-height: 0;
  flex-direction: column;
  background: var(--background);
}

.bar-title {
  margin: 0;
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 16px;
  font-weight: 600;
}

.notice-text {
  min-width: 0;
  flex: 1;
}

.banner-btn {
  flex-shrink: 0;
  min-height: 30px;
  padding: 0 10px;
  border: 1px solid currentcolor;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}
</style>

<script setup lang="ts">
import { computed } from 'vue';

import type { EditMode, ProviderView } from '@chaptale/agent-host/protocol';

import { type MobileTheme, usePrefsStore } from '@/platform';

const props = withDefaults(
  defineProps<{
    providers: ProviderView[];
    defaultMode: EditMode;
    workCount?: number;
  }>(),
  {
    workCount: 0
  }
);

const emit = defineEmits<{
  openProviders: [];
  openAppearance: [];
  openPackages: [];
  openLogs: [];
  updateDefaultMode: [mode: EditMode];
}>();

const prefs = usePrefsStore();

const THEME_LABELS: Record<MobileTheme, string> = {
  light: '浅色',
  warm: '暖色',
  dark: '深色'
};

const MODES: { value: EditMode; label: string }[] = [
  { value: 'review', label: '审阅' },
  { value: 'discuss', label: '讨论' },
  { value: 'direct', label: '直接修改' }
];

const currentThemeLabel = computed(() => THEME_LABELS[prefs.theme]);
const currentModeLabel = computed(() => MODES.find(item => item.value === props.defaultMode)?.label ?? '审阅');
</script>

<template>
  <div class="settings-scroll">
    <div class="m-card group-card">
      <button type="button" class="nav-row" @click="emit('openProviders')">
        <span class="i-mingcute-ai-line size-5 row-accent" aria-hidden="true" />
        <span class="row-label">模型与供应商</span>
        <span class="row-value">{{ providers.length }} 个</span>
        <span class="i-mingcute-right-line size-4 row-arrow" aria-hidden="true" />
      </button>

      <button type="button" class="nav-row" @click="emit('openAppearance')">
        <span class="i-mingcute-palette-line size-5 row-accent" aria-hidden="true" />
        <span class="row-label">外观与阅读</span>
        <span class="row-value">{{ currentThemeLabel }} · {{ prefs.fontSize }}px</span>
        <span class="i-mingcute-right-line size-4 row-arrow" aria-hidden="true" />
      </button>

      <button type="button" class="nav-row" @click="emit('openPackages')">
        <span class="i-mingcute-transfer-line size-5 row-accent" aria-hidden="true" />
        <span class="row-label">作品包导入与导出</span>
        <span class="row-value">{{ workCount }} 部作品</span>
        <span class="i-mingcute-right-line size-4 row-arrow" aria-hidden="true" />
      </button>
    </div>

    <div class="m-card mode-card">
      <div class="mode-head">
        <span class="i-mingcute-edit-line size-5 row-accent" aria-hidden="true" />
        <span class="row-label">默认修改模式</span>
        <span class="row-value">{{ currentModeLabel }}</span>
      </div>
      <div class="pill-group" role="radiogroup" aria-label="默认修改模式">
        <button
          v-for="item in MODES"
          :key="item.value"
          type="button"
          class="pill-btn"
          :class="{ 'is-active': defaultMode === item.value }"
          @click="emit('updateDefaultMode', item.value)"
        >
          {{ item.label }}
        </button>
      </div>
    </div>

    <div class="m-card group-card">
      <button type="button" class="nav-row" @click="emit('openLogs')">
        <span class="i-mingcute-terminal-box-line size-5 row-muted" aria-hidden="true" />
        <span class="row-label">本地运行日志</span>
        <span class="row-value">{{ prefs.logs.length }} 条</span>
        <span class="i-mingcute-right-line size-4 row-arrow" aria-hidden="true" />
      </button>
    </div>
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
  padding: 14px 14px max(24px, env(safe-area-inset-bottom));
}

:global(:root[data-keyboard-open='true']) .settings-scroll {
  padding-bottom: 14px;
}

.group-card {
  padding: 2px 0;
}

.nav-row {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  width: 100%;
  padding: 8px 14px;
  border: 0;
  border-bottom: 1px solid var(--border-subtle);
  background: transparent;
  color: var(--foreground);
  font-size: 15px;
  text-align: left;
  cursor: pointer;

  &:last-child {
    border-bottom: 0;
  }

  &:active {
    background: var(--surface-hover);
  }
}

.row-accent {
  flex-shrink: 0;
  color: var(--primary-solid);
}

.row-muted,
.row-arrow {
  flex-shrink: 0;
  color: var(--muted-foreground);
}

.row-label {
  min-width: 0;
  flex: 1;
}

.row-value {
  flex-shrink: 0;
  color: var(--muted-foreground);
  font-size: 13px;
}

.mode-card {
  gap: 10px;
  padding: 14px;
}

.mode-head {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 15px;
}

.pill-group {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.pill-btn {
  min-height: 42px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: var(--foreground);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;

  &.is-active {
    border-color: var(--primary-solid);
    background: var(--secondary);
    color: var(--secondary-foreground);
  }
}
</style>

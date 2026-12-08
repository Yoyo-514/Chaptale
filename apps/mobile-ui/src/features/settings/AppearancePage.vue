<script setup lang="ts">
import { type MobileTheme, usePrefsStore } from '@/platform';

const prefs = usePrefsStore();

const THEMES: { value: MobileTheme; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'warm', label: '暖色' },
  { value: 'dark', label: '深色' }
];
</script>

<template>
  <div class="settings-scroll">
    <div class="m-card form-card">
      <div class="field-label">主题配色</div>
      <div class="pill-group" role="radiogroup" aria-label="界面主题">
        <button
          v-for="item in THEMES"
          :key="item.value"
          type="button"
          class="pill-btn"
          :class="{ 'is-active': prefs.theme === item.value }"
          @click="prefs.setTheme(item.value)"
        >
          {{ item.label }}
        </button>
      </div>
    </div>

    <div class="m-card form-card">
      <div class="size-head">
        <span class="field-label">正文字号</span>
        <span class="size-value">{{ prefs.fontSize }}px</span>
      </div>
      <div class="size-actions">
        <button type="button" class="m-secondary-btn size-btn" @click="prefs.setFontSize(prefs.fontSize - 1)">
          A-
        </button>
        <button type="button" class="m-secondary-btn size-btn" @click="prefs.setFontSize(prefs.fontSize + 1)">
          A+
        </button>
      </div>
      <p class="preview-text">夜色落在长街尽头，窗前的灯光微微摇晃，纸页上刚落下第一行字。</p>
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

.form-card {
  gap: 12px;
  padding: 14px;
}

.field-label {
  color: var(--muted-foreground);
  font-size: 13px;
  font-weight: 500;
}

.pill-group {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.pill-btn {
  min-height: 44px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;

  &.is-active {
    border-color: var(--primary-solid);
    background: var(--secondary);
    color: var(--secondary-foreground);
  }
}

.size-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.size-value {
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.size-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.size-btn {
  width: 100%;
}

.preview-text {
  margin: 4px 0 0;
  padding: 12px;
  border-radius: 10px;
  background: var(--surface);
  color: var(--foreground);
  font-size: var(--editor-font-size);
  line-height: 1.8;
}
</style>

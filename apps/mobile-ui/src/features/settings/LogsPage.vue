<script setup lang="ts">
import { usePrefsStore } from '@/platform';

const prefs = usePrefsStore();
</script>

<template>
  <div class="settings-scroll">
    <pre class="log-box m-card">{{ prefs.logs.length > 0 ? prefs.logs.join('\n') : '暂无运行日志' }}</pre>
  </div>
</template>

<style lang="scss" scoped>
.settings-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
  padding: 14px 14px max(24px, env(safe-area-inset-bottom));
}

.log-box {
  margin: 0;
  padding: 14px;
  color: var(--muted-foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>

<script setup lang="ts">
import { onMounted } from 'vue';

import { SettingsSectionView as SettingsSection } from '@/features/settings';
import { hasDesktopApi } from '@/utils/desktop-api';

import CloudAccounts from './components/CloudAccounts.vue';
import { useCloudSyncStore } from './store';
const cloud = useCloudSyncStore();
onMounted(() => {
  if (hasDesktopApi()) void cloud.load();
});
</script>
<template>
  <SettingsSection
    title="云端账户"
    title-id="settings-cloud-sync-title"
    description="登录 Dropbox 或 OneDrive 后，可以在作品库备份和恢复作品。登录凭据保存在本机，各账户的加密状态见下方。"
    ><div class="cloud-sync"><CloudAccounts /></div
  ></SettingsSection>
</template>
<style lang="scss">
@use './styles/settings';
</style>

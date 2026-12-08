import { defineStore } from 'pinia';
import { ref } from 'vue';

import { useAgentStore } from '@/features/agent';
import { useWorksStore } from '@/features/works';
import { useWriterStore } from '@/features/writer';
import { connectMobileHost, initBackNavigation, initKeyboard, usePrefsStore } from '@/platform';

export type ShellOverlay = 'none' | 'chat' | 'settings';
export type BootStatus = 'connecting' | 'ready' | 'error';

export const useShellStore = defineStore('mobile-shell', () => {
  const prefs = usePrefsStore();
  const works = useWorksStore();
  const writer = useWriterStore();
  const agent = useAgentStore();

  const status = ref<BootStatus>('connecting');
  const statusMessage = ref('正在启动本地服务…');
  const overlay = ref<ShellOverlay>('none');
  const returnOverlay = ref<'none' | 'chat'>('none');
  const settingsInitialPage = ref<'home' | 'providers'>('home');

  async function boot(): Promise<void> {
    prefs.applyTheme();
    status.value = 'connecting';
    statusMessage.value = '正在启动本地服务…';

    try {
      await Promise.all([initKeyboard(), initBackNavigation()]);
      await connectMobileHost();
      prefs.log('本地宿主已连接');

      await works.init();
      await Promise.all([writer.init(), agent.init()]);

      // 首次无作品时默认停在 AI 对话覆盖层，已有作品直接进入写作主页。
      overlay.value = works.works.length === 0 ? 'chat' : 'none';
      status.value = 'ready';
      statusMessage.value = '';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      status.value = 'error';
      statusMessage.value = message;
      prefs.log(`启动失败：${message}`);
    }
  }

  function openChat() {
    overlay.value = 'chat';
  }

  function openSettings(from: 'none' | 'chat' = 'none', page: 'home' | 'providers' = 'home') {
    returnOverlay.value = from;
    settingsInitialPage.value = page;
    overlay.value = 'settings';
  }

  function closeSettings() {
    overlay.value = returnOverlay.value;
    settingsInitialPage.value = 'home';
  }

  function closeChat() {
    overlay.value = 'none';
  }

  function dispose() {
    writer.dispose();
    agent.dispose();
    works.dispose();
  }

  return {
    status,
    statusMessage,
    overlay,
    returnOverlay,
    settingsInitialPage,
    boot,
    openChat,
    openSettings,
    closeSettings,
    closeChat,
    dispose
  };
});

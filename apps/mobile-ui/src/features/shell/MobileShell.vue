<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue';

import type { Work } from '@chaptale/creation/contracts';

import { ApprovalSheet, ChatView, useAgentStore } from '@/features/agent';
import { SettingsView } from '@/features/settings';
import { useWorksStore } from '@/features/works';
import { WriterView, useWriterStore } from '@/features/writer';
import { useBackHandler } from '@/platform';

import { useShellStore } from './store.ts';

const appIconUrl = `${import.meta.env.BASE_URL}icon.png`;

const shell = useShellStore();
const works = useWorksStore();
const writer = useWriterStore();
const agent = useAgentStore();

const runningModels = computed(() =>
  agent.snapshot.sessions
    .filter(session => session.running && session.model)
    .map(session => `${session.model!.provider}/${session.model!.id}`)
);

async function handleWorkImported({ work, replaced }: { work: Work; replaced: boolean }) {
  const hadNoWorks = works.works.length === 0;
  const sameActiveWork = works.activeWorkId === work.id;
  await works.refresh();
  works.selectWork(work.id);
  if (replaced && sameActiveWork) {
    await writer.reloadActiveWork();
  }
  await agent.refreshHistory();
  if (hadNoWorks && shell.returnOverlay === 'chat') {
    shell.returnOverlay = 'none';
  }
}

useBackHandler(
  () => shell.overlay === 'chat' && works.works.length > 0,
  () => shell.closeChat()
);

onMounted(() => {
  void shell.boot();
});

onUnmounted(() => {
  shell.dispose();
});
</script>

<template>
  <div class="mobile-shell">
    <div v-if="shell.status === 'ready'" class="shell-stage">
      <!-- 写作页常驻挂载，打开 AI 对话或设置覆盖层时保留全部正文与光标状态。 -->
      <WriterView
        :agent-running="agent.anyRunning"
        :pending-review-count="agent.pendingReviewCount"
        @open-chat="shell.openChat()"
        @open-settings="shell.openSettings('none', 'home')"
      />

      <div v-if="shell.overlay === 'chat'" class="shell-overlay">
        <ChatView
          :can-return-writer="works.works.length > 0"
          @close="shell.closeChat()"
          @open-settings="page => shell.openSettings('chat', page)"
        />
      </div>

      <div v-else-if="shell.overlay === 'settings'" class="shell-overlay">
        <SettingsView
          :initial-page="shell.settingsInitialPage"
          :works="works.works"
          :active-work-id="works.activeWorkId"
          :active-work-dirty="writer.dirty"
          :running-models="runningModels"
          @close="shell.closeSettings()"
          @work-imported="handleWorkImported"
        />
      </div>

      <ApprovalSheet />
    </div>

    <Transition name="boot-fade">
      <div v-if="shell.status !== 'ready'" class="boot-screen">
        <img class="boot-logo" :src="appIconUrl" alt="" aria-hidden="true" />
        <div class="boot-brand">Chaptale</div>
        <p class="boot-status">{{ shell.statusMessage }}</p>
        <button v-if="shell.status === 'error'" type="button" class="m-primary-btn" @click="shell.boot()">
          重试连接
        </button>
      </div>
    </Transition>
  </div>
</template>

<style lang="scss" scoped>
.mobile-shell {
  position: relative;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--background);
}

.shell-stage {
  position: relative;
  height: 100%;
  width: 100%;
  overflow: hidden;
}

.shell-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  background: var(--background);
}

.boot-screen {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  background: var(--background);
  text-align: center;
}

.boot-logo {
  width: 64px;
  height: 64px;
  object-fit: contain;
}

.boot-brand {
  color: var(--foreground);
  font-size: 24px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.boot-status {
  margin: 0;
  max-width: 280px;
  color: var(--muted-foreground);
  font-size: 14px;
}

.boot-fade-leave-active {
  transition: opacity 160ms ease;
}

.boot-fade-leave-to {
  opacity: 0;
}
</style>

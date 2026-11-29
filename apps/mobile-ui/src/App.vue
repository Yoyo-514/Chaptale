<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue';

import type { AgentClient } from '@chaptale/agent-host/protocol';
import type { Work } from '@chaptale/creation/contracts';

import AgentCheck from './AgentCheck.vue';
import { connectHost, type HostClients } from './host.ts';

// 验证界面到宿主的整条链路，不是正式界面。
const status = ref('正在连接宿主…');
const works = ref<Work[]>([]);
const lastEvent = ref('');
const agent = shallowRef<AgentClient>();
let host: HostClients | undefined;

async function refresh() {
  const result = await host!.creation.request('listWorks', {});
  if (result.ok) works.value = result.value;
  else status.value = result.error.message;
}

async function createWork() {
  const result = await host!.creation.request('createWork', {
    commandId: crypto.randomUUID(),
    title: `新作品 ${works.value.length + 1}`,
    kind: 'novel'
  });
  if (!result.ok) status.value = result.error.message;
  await refresh();
}

onMounted(async () => {
  try {
    host = await connectHost();
    host.creation.subscribe(event => (lastEvent.value = JSON.stringify(event)));
    status.value = '宿主已就绪';
    agent.value = host.agent;
    await refresh();
  } catch (error) {
    status.value = error instanceof Error ? error.message : String(error);
  }
});
</script>

<template>
  <main>
    <p data-testid="status">{{ status }}</p>
    <button type="button" :disabled="status !== '宿主已就绪'" @click="createWork">新建作品</button>
    <ul data-testid="works">
      <li v-for="work in works" :key="work.id">{{ work.title }}</li>
    </ul>
    <p data-testid="event">最近事件：{{ lastEvent }}</p>
    <AgentCheck v-if="agent" :agent="agent" />
  </main>
</template>

<style>
main {
  padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom));
  font:
    16px/1.6 system-ui,
    sans-serif;
}
button,
input,
select,
textarea {
  min-height: 44px;
  font: inherit;
}
button {
  padding: 0 16px;
}
input,
select,
textarea {
  box-sizing: border-box;
  width: 100%;
}
p {
  overflow-wrap: anywhere;
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue';

import type { BranchView, SessionView } from '@chaptale/agent-host/protocol';

import { createTranscriptMemory } from '../transcript-viewport';
import MessageList from './MessageList.vue';

/** 命中所在的另一分支：只读显示，按搜索栏定位命中的消息；会话本身的分支、输入框和运行状态不受影响。 */
const props = defineProps<{
  session: SessionView;
  branch: BranchView;
  search: { terms: readonly string[]; hits: readonly string[]; target: { entryId: string } };
  visible: boolean;
}>();
const body = ref<HTMLElement>();
const memory = createTranscriptMemory();
const view = computed<SessionView>(() => ({
  ...props.session,
  messages: props.branch.messages,
  running: false,
  compacting: false,
  queued: undefined,
  retrying: undefined
}));
</script>

<template>
  <div ref="body" class="agent-body agent-message-scroll">
    <div class="agent-column">
      <MessageList
        :session="view"
        readonly
        :visible="visible"
        :viewport="body"
        :memory="memory"
        :approvals="[]"
        :outgoing="[]"
        :search="search"
      />
    </div>
  </div>
</template>

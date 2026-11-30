<script setup lang="ts">
import { computed, ref } from 'vue';

import type { BranchView, SessionView } from '@chaptale/agent-host/protocol';

import { messageHits } from '../history-search';
import { createTranscriptMemory } from '../transcript-viewport';
import MessageList from './MessageList.vue';

/** 命中所在的另一分支：只读显示，定位到命中的消息；会话本身的分支、输入框和运行状态不受影响。 */
const props = defineProps<{
  session: SessionView;
  branch: BranchView;
  entryId: string;
  terms: readonly string[];
  visible: boolean;
}>();
const body = ref<HTMLElement>();
const memory = createTranscriptMemory();
const target = computed(() => ({ entryId: props.entryId }));
const view = computed<SessionView>(() => ({
  ...props.session,
  messages: props.branch.messages,
  running: false,
  compacting: false,
  queued: undefined,
  retrying: undefined
}));
const search = computed(() => ({
  terms: props.terms,
  hits: messageHits(props.branch.messages, props.terms),
  target: target.value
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

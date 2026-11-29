<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

import type { AgentClient, Approval, ChatMessage, ModelChoice, ProviderSave } from '@chaptale/agent-host/protocol';

// 验证手机上的模型配置、真实模型调用、流式输出与工具授权往返，不是正式界面。
const props = defineProps<{ agent: AgentClient }>();

const providerId = ref('');
const providerConfig = ref('');
const apiKey = ref('');
const models = ref<ModelChoice[]>([]);
/** 选项值是 [provider, id] 的 JSON：模型 ID 本身可能含斜杠。 */
const model = ref('');
const session = ref<string>();
const messages = ref<ChatMessage[]>([]);
const approvals = ref<Approval[]>([]);
const running = ref(false);
const draft = ref('');
const notice = ref('');
let unsubscribe: (() => void) | undefined;

const roles: Record<string, string> = { user: '作者', assistant: 'Agent', toolResult: '工具结果' };
const modelKey = (item: ModelChoice) => JSON.stringify([item.provider, item.id]);

function report(error: unknown) {
  notice.value = error instanceof Error ? error.message : String(error);
}

async function saveProvider() {
  notice.value = '';
  try {
    const input: ProviderSave = { id: providerId.value.trim(), config: JSON.parse(providerConfig.value) };
    if (apiKey.value) input.apiKey = apiKey.value;
    await props.agent.request('saveProvider', input);
    apiKey.value = '';
    notice.value = '模型配置已保存';
  } catch (error) {
    report(error);
  }
}

async function send() {
  const text = draft.value;
  notice.value = '';
  try {
    if (!session.value) {
      const [provider, id] = JSON.parse(model.value) as [string, string];
      session.value = await props.agent.request('create', { model: { provider, id }, workId: null });
    }
    await props.agent.request('prompt', { id: session.value, text });
    if (draft.value === text) draft.value = '';
  } catch (error) {
    report(error);
  }
}

function approve(id: string, allow: boolean) {
  void props.agent.request('approve', { id, allow }).catch(report);
}

onMounted(async () => {
  unsubscribe = props.agent.subscribe(event => {
    switch (event.kind) {
      case 'models':
        models.value = event.models;
        break;
      case 'approval':
        approvals.value.push(event.approval);
        break;
      case 'approval-closed':
        approvals.value = approvals.value.filter(item => item.id !== event.id);
        break;
      case 'session':
        // 一轮结束时宿主给出以落盘记录为准的完整列表。
        if (event.session.id === session.value) messages.value = event.session.messages;
        break;
      case 'message':
        if (event.id === session.value) messages.value[event.index] = event.message;
        break;
      case 'delta':
        if (event.id === session.value) messages.value[event.index][event.field] += event.text;
        break;
      case 'running':
        if (event.id !== session.value) break;
        running.value = event.running;
        if (event.error) notice.value = event.error;
        break;
    }
  });
  try {
    const state = await props.agent.request('state', undefined);
    models.value = state.models;
    approvals.value = state.approvals;
  } catch (error) {
    report(error);
  }
});

onUnmounted(() => unsubscribe?.());
</script>

<template>
  <section aria-labelledby="model-heading">
    <h2 id="model-heading">模型</h2>
    <input v-model="providerId" aria-label="供应商 ID" placeholder="供应商 ID" autocapitalize="off" />
    <textarea
      v-model="providerConfig"
      aria-label="供应商配置"
      rows="4"
      placeholder="models.json 里的供应商条目，JSON 格式，不含密钥"
      autocapitalize="off"
      spellcheck="false"
    ></textarea>
    <input
      v-model="apiKey"
      aria-label="API 密钥"
      type="password"
      placeholder="API 密钥，留空则沿用已保存的"
      autocomplete="off"
    />
    <button type="button" :disabled="!providerId.trim() || !providerConfig.trim()" @click="saveProvider">
      保存模型配置
    </button>
  </section>
  <section aria-labelledby="chat-heading">
    <h2 id="chat-heading">对话</h2>
    <select v-model="model" aria-label="模型" :disabled="session !== undefined">
      <option value="" disabled>选择模型</option>
      <option v-for="item in models" :key="modelKey(item)" :value="modelKey(item)">
        {{ item.provider }} / {{ item.name }}
      </option>
    </select>
    <ol data-testid="messages">
      <li v-for="(message, index) in messages" :key="index" :data-role="message.role">
        <strong>{{ roles[message.role] ?? message.role }}</strong>
        <p v-if="message.thinking" class="thinking">{{ message.thinking }}</p>
        <p>{{ message.text }}</p>
      </li>
    </ol>
    <div v-for="approval in approvals" :key="approval.id" class="approval">
      <p>Agent 请求使用工具 {{ approval.toolName }}</p>
      <button type="button" @click="approve(approval.id, true)">允许</button>
      <button type="button" @click="approve(approval.id, false)">拒绝</button>
    </div>
    <textarea v-model="draft" aria-label="消息" rows="3" placeholder="发给 Agent 的消息"></textarea>
    <button type="button" :disabled="!model || !draft.trim()" @click="send">发送</button>
    <p data-testid="agent-status">{{ running ? '正在生成…' : notice }}</p>
  </section>
</template>

<style scoped>
section {
  display: grid;
  gap: 8px;
  margin-top: 24px;
}
li p {
  margin: 4px 0;
  white-space: pre-wrap;
}
.thinking {
  opacity: 0.6;
}
.approval button {
  margin-right: 8px;
}
</style>

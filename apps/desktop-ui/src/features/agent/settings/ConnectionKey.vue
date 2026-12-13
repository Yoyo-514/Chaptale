<script setup lang="ts">
import { AppCheckbox } from '@/components/AppCheckbox';
import { AppInput } from '@/components/AppInput';

import type { useConnectionDraft } from './connection-draft';

const props = defineProps<{ draft: ReturnType<typeof useConnectionDraft>; placeholder: string }>();
function selectHeader(name: string, checked: boolean) {
  const draft = props.draft;
  draft.headers = checked ? [...draft.headers, name] : draft.headers.filter(item => item !== name);
}
</script>

<template>
  <label>
    API 密钥
    <AppInput
      :model-value="draft.key"
      type="password"
      autocomplete="new-password"
      :placeholder="draft.hasKey && !draft.changed && !draft.clear ? '已保存，留空保持不变' : placeholder"
      @update:model-value="draft.setKey"
    />
  </label>
  <p v-if="draft.cleared" class="agent-field-help" role="status">服务地址已更换，已清空刚才填写的密钥。</p>
  <p v-if="draft.native" class="agent-field-help">
    此供应商优先使用 pi 原生凭据。清除上方密钥不会退出原生登录。更换服务请使用新供应商标识。
  </p>
  <label v-if="draft.hasKey && !draft.key && !draft.changed" class="agent-check">
    <AppCheckbox v-model="draft.clear" aria-label="清除已保存的 API 密钥" />清除已保存的 API 密钥
  </label>
  <template v-if="draft.changed && !draft.native && (draft.hasKey || draft.headerNames.length)">
    <p class="agent-field-help connection-change">
      服务从 {{ draft.from ?? '未知地址' }} 改为
      {{ draft.to ?? '未确定地址' }}。未选择的旧密钥和请求头不会发送，保存后会移除。
    </p>
    <template v-if="draft.from && draft.to">
      <label v-if="draft.hasKey && !draft.key" class="agent-check">
        <AppCheckbox v-model="draft.reuse" aria-label="继续使用原密钥" />继续使用原密钥
      </label>
      <label v-for="name in draft.headerNames" :key="name" class="agent-check connection-change">
        <AppCheckbox
          :model-value="draft.headers.includes(name)"
          :aria-label="`沿用请求头 ${name}`"
          @update:model-value="selectHeader(name, $event === true)"
        />沿用请求头 {{ name }}
      </label>
    </template>
  </template>
</template>

<style scoped>
.connection-change {
  overflow-wrap: anywhere;
}
</style>

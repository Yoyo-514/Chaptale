import { computed, reactive, ref, watch } from 'vue';

import type { ConnectionCredentials, NativeProvider } from '@chaptale/agent-host/protocol';

type SavedConnection = Pick<NativeProvider, 'baseUrl' | 'headers' | 'models' | 'modelOverrides'> & {
  hasApiKey: boolean;
  nativeCredential?: boolean;
};

/** 只保存选择，不把旧密钥带回界面。地址编辑结束后再决定是否清空新输入。 */
export function useConnectionDraft(saved: () => SavedConnection | null | undefined, address: () => string | undefined) {
  const from = computed(() => URL.parse(saved()?.baseUrl ?? '')?.origin);
  const to = computed(() => URL.parse(address() ?? '')?.origin);
  const changed = computed(() => !!saved() && (!from.value || from.value !== to.value));
  const key = ref('');
  const clear = ref(false);
  const reuse = ref(false);
  const cleared = ref(false);
  const headers = ref<string[]>([]);
  let typedFor: string | undefined;
  const headerNames = computed(() => {
    const old = saved();
    const sources = [old, ...(old?.models ?? []), ...Object.values(old?.modelOverrides ?? {})];
    return [...new Set(sources.flatMap(item => Object.keys(item?.headers ?? {})))];
  });

  function resetChoices() {
    clear.value = false;
    reuse.value = false;
    headers.value = [];
  }
  watch(to, resetChoices, { flush: 'sync' });

  function setKey(value: string) {
    key.value = value;
    typedFor = to.value;
    clear.value = false;
    reuse.value = false;
    cleared.value = false;
  }
  function finishAddress() {
    if (key.value && typedFor && typedFor !== to.value) {
      key.value = '';
      cleared.value = true;
    }
  }
  function input(): ConnectionCredentials {
    finishAddress();
    const credentials: ConnectionCredentials = {};
    if (key.value) credentials.apiKey = key.value;
    if (clear.value) credentials.clearApiKey = true;
    if (changed.value && from.value && to.value && (reuse.value || headers.value.length)) {
      credentials.transfer = { from: from.value, to: to.value, apiKey: reuse.value, headers: [...headers.value] };
    }
    return credentials;
  }
  return reactive({
    key,
    clear,
    reuse,
    cleared,
    headers,
    headerNames,
    from,
    to,
    changed,
    hasKey: computed(() => !!saved()?.hasApiKey),
    native: computed(() => !!saved()?.nativeCredential),
    setKey,
    finishAddress,
    input,
    reset() {
      setKey('');
      resetChoices();
    }
  });
}

import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';

import type { BranchView, ChatMessage, HistorySearchScope, HistorySearchSession } from '@chaptale/agent-host/protocol';
import { containsAllTerms, searchTerms } from '@chaptale/creation/text';

import { useCreationStore } from '@/features/creation';
import { getDesktopApi, toErrorMessage } from '@/utils/desktop-api';

/** 输入停下这么久再搜索，连续打字不逐字请求。 */
const searchDelay = 250;

/** 点开命中后查看的消息：id 是会话句柄；命中在另一分支时 branch 是那条分支的只读内容。 */
export interface HistorySearchLocation {
  id: string;
  entryId: string;
  branch?: BranchView;
}

/** 消息里能搜到的文字，与宿主的会话索引一致：作者消息的正文和选区原文、Agent 回复的正文。 */
function searchableText(message: ChatMessage): string | undefined {
  if (message.role === 'assistant') return message.text;
  if (message.role === 'user') return `${message.text}\n${message.editorContext?.selection ?? ''}`;
  return undefined;
}

/** 按显示顺序列出命中的消息：全部关键词都出现在同一条消息里。 */
export function messageHits(messages: readonly ChatMessage[], terms: readonly string[]): string[] {
  return messages.flatMap(message => {
    const text = searchableText(message);
    return message.entryId && text !== undefined && containsAllTerms(text, terms) ? [message.entryId] : [];
  });
}

/** 作者消息依赖选区原文才覆盖全部关键词：正文未覆盖全部词且存在选区。只对命中的消息调用。 */
export function hitInSelection(message: ChatMessage, terms: readonly string[]): boolean {
  return (
    message.role === 'user' &&
    terms.length > 0 &&
    Boolean(message.editorContext?.selection) &&
    !containsAllTerms(message.text, terms)
  );
}

/**
 * “全部历史”的搜索：搜索词、范围、结果和展开状态放在这里。
 * 标题由界面按同一规则匹配；消息由宿主查会话索引。
 */
export const useHistorySearchStore = defineStore('history-search', () => {
  const query = ref('');
  /** all、independent 或 work:<作品 ID>。 */
  const filter = ref('all');
  const result = ref<HistorySearchSession[]>();
  /** 宿主正在把还没进索引的历史文件读进来。 */
  const building = ref(false);
  const searching = ref(false);
  const error = ref('');
  /** 展开了全部命中的会话，按历史文件区分。 */
  const expanded = ref(new Set<string>());
  /** 正在查看的命中；关闭搜索栏或切换会话时清掉。 */
  const located = shallowRef<HistorySearchLocation>();
  const terms = computed(() => searchTerms(query.value));
  const sessions = computed(() => new Map(result.value?.map(session => [session.file, session])));
  let version = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function scope(): HistorySearchScope {
    if (filter.value === 'all' || filter.value === 'independent') return filter.value;
    return { workId: filter.value.slice('work:'.length) };
  }

  async function run() {
    clearTimeout(timer);
    const current = ++version;
    error.value = '';
    if (!terms.value.length) {
      result.value = undefined;
      searching.value = false;
      return;
    }
    result.value = undefined;
    searching.value = true;
    try {
      const found = await getDesktopApi().agentHost.request('searchHistory', { query: query.value, scope: scope() });
      if (current !== version) return;
      result.value = found;
      error.value = '';
    } catch (cause) {
      if (current === version) {
        result.value = undefined;
        error.value = toErrorMessage(cause);
      }
    } finally {
      if (current === version) searching.value = false;
    }
  }

  /** 搜索词或范围变了：上一代请求与结果立刻作废，稍后按最新的输入搜索。 */
  function schedule() {
    clearTimeout(timer);
    version++;
    result.value = undefined;
    error.value = '';
    expanded.value = new Set();
    if (!terms.value.length) {
      searching.value = false;
      return;
    }
    searching.value = true;
    timer = setTimeout(() => void run(), searchDelay);
  }

  /** 进入历史页：从命中返回时搜索原样保留；否则清空搜索，范围回到当前作品。 */
  function enter() {
    if (located.value) return;
    clearTimeout(timer);
    version++;
    const workId = useCreationStore().workId;
    query.value = '';
    filter.value = workId ? `work:${workId}` : 'all';
    result.value = undefined;
    searching.value = false;
    error.value = '';
    expanded.value = new Set();
  }

  function expand(file: string) {
    expanded.value = new Set([...expanded.value, file]);
  }

  /** 每次定位都换一个新对象，同一条消息再定位一次也会滚过去。 */
  function locate(id: string, entryId: string, branch?: BranchView) {
    located.value = { id, entryId, ...(branch && { branch }) };
  }

  function close() {
    located.value = undefined;
  }

  return {
    query,
    filter,
    result,
    building,
    searching,
    error,
    expanded,
    located,
    terms,
    sessions,
    run,
    schedule,
    enter,
    expand,
    locate,
    close
  };
});

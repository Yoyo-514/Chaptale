import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import type { Work } from '@chaptale/creation/contracts';

import { getHost, usePrefsStore } from '@/platform';

export const useWorksStore = defineStore('mobile-works', () => {
  const prefs = usePrefsStore();

  const works = ref<Work[]>([]);
  const activeWorkId = ref<string | null>(null);
  const loading = ref(false);
  const notice = ref('');

  let unsubscribe: (() => void) | null = null;
  let refreshSeq = 0;

  const activeWork = computed(() => works.value.find(item => item.id === activeWorkId.value) ?? null);

  async function refresh(): Promise<void> {
    const seq = ++refreshSeq;
    loading.value = true;
    try {
      const res = await getHost().creation.request('listWorks', {});
      if (seq !== refreshSeq) return;
      if (!res.ok) {
        notice.value = res.error.message;
        return;
      }
      notice.value = '';
      const sorted = [...res.value].sort((a, b) => b.updatedAt - a.updatedAt);
      works.value = sorted;

      if (sorted.length === 0) {
        activeWorkId.value = null;
        return;
      }

      if (activeWorkId.value && sorted.some(item => item.id === activeWorkId.value)) return;

      const remembered = prefs.lastWorkId;
      if (remembered && sorted.some(item => item.id === remembered)) {
        activeWorkId.value = remembered;
        return;
      }

      activeWorkId.value = sorted[0].id;
      prefs.rememberWork(sorted[0].id);
    } catch (error) {
      if (seq === refreshSeq) {
        notice.value = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (seq === refreshSeq) loading.value = false;
    }
  }

  async function init(): Promise<void> {
    if (!unsubscribe) {
      unsubscribe = getHost().creation.subscribe(event => {
        if (event.change.kind === 'library' || event.change.kind === 'work') {
          void refresh();
        }
      });
    }
    await refresh();
  }

  function dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
  }

  function selectWork(id: string): void {
    if (!works.value.some(item => item.id === id)) return;
    activeWorkId.value = id;
    prefs.rememberWork(id);
  }

  async function createWork(title: string, kind: Work['kind'] = 'novel'): Promise<Work | null> {
    const trimmed = title.trim();
    if (!trimmed) return null;
    const res = await getHost().creation.request('createWork', {
      commandId: crypto.randomUUID(),
      title: trimmed,
      kind
    });
    if (!res.ok) {
      notice.value = res.error.message;
      return null;
    }
    notice.value = '';
    prefs.log(`新建作品：${res.value.title}`);
    await refresh();
    selectWork(res.value.id);
    return res.value;
  }

  return {
    works,
    activeWorkId,
    activeWork,
    loading,
    notice,
    init,
    dispose,
    refresh,
    selectWork,
    createWork
  };
});

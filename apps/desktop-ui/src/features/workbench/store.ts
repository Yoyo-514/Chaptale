import { defineStore } from 'pinia';
import { ref } from 'vue';

export type SidebarView = 'explorer' | 'search' | 'images';

export const useWorkbenchStore = defineStore('workbench-navigation', () => {
  const sidebarOpen = ref(true);
  const auxiliaryOpen = ref(false);
  /** 会话视图里的子页：历史和会话设置带「返回会话」，另一分支的只读查看带「返回结果」。 */
  const agentView = ref<'chat' | 'history' | 'settings' | 'branch'>('chat');
  const statusBarOpen = ref(true);
  const focusMode = ref(false);
  const sidebarView = ref<SidebarView>('explorer');
  const searchFocus = ref(0);
  /** 搜索面板的替换行是否展开。 */
  const searchReplace = ref(false);
  function openSearch(replace = false) {
    if (replace) searchReplace.value = true;
    sidebarView.value = 'search';
    sidebarOpen.value = true;
    focusMode.value = false;
    searchFocus.value++;
  }
  /** 打开左侧手动图像生成面板。 */
  function openImages() {
    sidebarView.value = 'images';
    sidebarOpen.value = true;
    focusMode.value = false;
  }
  function toggleSidebar(view: SidebarView = 'explorer') {
    if (view !== sidebarView.value) sidebarOpen.value = false;
    sidebarView.value = view;
    sidebarOpen.value = focusMode.value || !sidebarOpen.value;
    focusMode.value = false;
  }
  /** 在协作栏打开会话视图。 */
  function showAgent() {
    agentView.value = 'chat';
    auxiliaryOpen.value = true;
    focusMode.value = false;
  }
  function toggleAuxiliary() {
    if (auxiliaryOpen.value && !focusMode.value) auxiliaryOpen.value = false;
    else showAgent();
  }
  return {
    sidebarOpen,
    auxiliaryOpen,
    agentView,
    statusBarOpen,
    focusMode,
    sidebarView,
    searchFocus,
    searchReplace,
    openSearch,
    openImages,
    toggleSidebar,
    showAgent,
    toggleAuxiliary
  };
});

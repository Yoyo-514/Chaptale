import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';

import type {
  ManagedMcpServerView,
  ManagedMcpSnapshot,
  McpConfigScope,
  McpSelectableExposure,
  McpServerFormConfig
} from '@chaptale/agent-host/protocol';

import { useCreationStore } from '@/features/creation';
import { getDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { extractDefinedServerNames, mergeImportedMcpJson, type ParsedImportServer } from './model/json-import';

/** IPC 传输前解引用响应式代理，确保只传纯 JSON 数据。 */
const toPlain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** 管理 MCP 设置页的层级状态、宿主订阅、表单/导入/删除弹窗编排与写操作并发控制。 */
export function useMcpSettings() {
  const creation = useCreationStore();

  /** 当前查看的配置层级：全局页只看全局服务，作品页看全局与本作品合并后的结果。 */
  const level = ref<McpConfigScope>('global');
  const snapshot = ref<ManagedMcpSnapshot | null>(null);
  /** 各层级尚未保存的原生 mcp.json 文本；undefined 表示与已保存内容一致。 */
  const drafts = reactive<Record<McpConfigScope, string | undefined>>({ global: undefined, work: undefined });
  const jsonOpen = ref(false);
  const pendingOps = ref(0);
  const busy = computed(() => pendingOps.value > 0);
  const error = ref('');

  /** 单台服务表单弹窗状态。 */
  const form = reactive<{
    open: boolean;
    mode: 'create' | 'edit';
    initialName: string | undefined;
    initialConfig: McpServerFormConfig | undefined;
    error: string;
  }>({
    open: false,
    mode: 'create',
    initialName: undefined,
    initialConfig: undefined,
    error: ''
  });

  /** JSON 粘贴导入弹窗状态。 */
  const importer = reactive({ open: false, error: '' });

  /** 删除确认弹窗状态与目标分开保存，避免确认回调前清空目标。 */
  const removal = reactive<{ open: boolean; target: ManagedMcpServerView | null }>({
    open: false,
    target: null
  });

  /** 从作品页点“前往全局编辑”后，待全局快照到达即打开对应编辑弹窗。 */
  const pendingGlobalEdit = ref<string | null>(null);

  const activeWork = computed(() =>
    creation.workId ? creation.works.find(item => item.id === creation.workId) : undefined
  );
  const currentScopeLabel = computed(() => {
    if (level.value === 'global') return '全局';
    return activeWork.value ? `当前作品《${activeWork.value.title}》` : '当前作品';
  });
  const levels = computed(() => [
    { value: 'global', label: '全局' },
    ...(creation.workId
      ? [{ value: 'work', label: activeWork.value ? `当前作品《${activeWork.value.title}》` : '当前作品' }]
      : [])
  ]);
  const workId = computed(() => (level.value === 'work' ? creation.workId : null));
  const file = computed(() => (level.value === 'work' ? snapshot.value?.workFile : snapshot.value?.globalFile));
  const savedJson = computed(
    () => (level.value === 'work' ? snapshot.value?.workJson : snapshot.value?.globalJson) ?? ''
  );
  const fileErrors = computed(
    () => (level.value === 'work' ? snapshot.value?.workErrors : snapshot.value?.globalErrors) ?? []
  );
  const draft = computed({
    get: () => drafts[level.value] ?? savedJson.value,
    set: value => {
      drafts[level.value] = value === savedJson.value ? undefined : value;
    }
  });
  const dirty = computed(() => drafts[level.value] !== undefined);
  const globalServerNames = computed(() => [...extractDefinedServerNames(snapshot.value?.globalJson ?? '')]);
  const currentLevelDefinedNames = computed(() => extractDefinedServerNames(savedJson.value));

  // 单调序号 + workId 守卫：防止较早发起的请求或切换层级前的残留回执覆盖最新快照，
  // 同时允许写操作自己的返回值立即落地，不因同步事件触发的新查询而闪烁。
  let nextSeq = 0;
  let appliedSeq = 0;

  async function applyLatest(request: () => Promise<ManagedMcpSnapshot>) {
    const seq = ++nextSeq;
    const expectedWorkId = workId.value;
    const next = await request();
    if (seq < appliedSeq || expectedWorkId !== workId.value) return;
    appliedSeq = seq;
    snapshot.value = next;
    maybeOpenPendingGlobalEdit(next);
  }

  function maybeOpenPendingGlobalEdit(next: ManagedMcpSnapshot) {
    const name = pendingGlobalEdit.value;
    if (!name || level.value !== 'global' || next.workId !== null) return;
    pendingGlobalEdit.value = null;
    const target = next.servers.find(item => item.name === name && item.definedIn === 'global');
    if (target) openEditDialog(target);
  }

  async function runAction(request: () => Promise<ManagedMcpSnapshot>, onError?: (message: string) => void) {
    pendingOps.value++;
    error.value = '';
    try {
      await applyLatest(request);
      return true;
    } catch (cause) {
      const message = toErrorMessage(cause);
      if (onError) onError(message);
      else error.value = message;
      return false;
    } finally {
      pendingOps.value--;
    }
  }

  function refresh() {
    const id = workId.value;
    return runAction(() => getDesktopApi().agentHost.request('getMcpState', { workId: id }));
  }

  let offEvents: (() => void) | undefined;
  onMounted(() => {
    offEvents = getDesktopApi().agentHost.subscribe(event => {
      if (event.kind !== 'mcp') return;
      const id = workId.value;
      applyLatest(() => getDesktopApi().agentHost.request('getMcpState', { workId: id })).catch(cause => {
        error.value = toErrorMessage(cause);
      });
    });
    void refresh();
  });
  onBeforeUnmount(() => offEvents?.());

  watch(
    () => creation.workId,
    id => {
      drafts.work = undefined;
      if (!id) level.value = 'global';
    }
  );
  watch(workId, () => {
    appliedSeq = ++nextSeq;
    snapshot.value = null;
    void refresh();
  });
  watch(
    fileErrors,
    errors => {
      if (errors.length > 0) jsonOpen.value = true;
    },
    { immediate: true }
  );

  function setLevel(next: McpConfigScope) {
    level.value = next;
  }

  function discardRawDraft() {
    drafts[level.value] = undefined;
  }

  function openCreateDialog(preset?: { name: string; config: McpServerFormConfig }) {
    form.mode = 'create';
    form.initialName = preset?.name;
    form.initialConfig = preset ? toPlain(preset.config) : undefined;
    form.error = '';
    form.open = true;
  }

  function openEditDialog(server: ManagedMcpServerView) {
    form.mode = 'edit';
    form.initialName = server.name;
    form.initialConfig = toPlain(server.config);
    form.error = '';
    form.open = true;
  }

  function editInGlobal(server: ManagedMcpServerView) {
    pendingGlobalEdit.value = server.name;
    level.value = 'global';
  }

  function openImportDialog() {
    importer.error = '';
    importer.open = true;
  }

  function fillFormFromImport(payload: { name: string; config: McpServerFormConfig }) {
    importer.open = false;
    openCreateDialog(payload);
  }

  async function submitServer(payload: { name: string; config: McpServerFormConfig }) {
    const scope = level.value;
    const id = workId.value;
    const mode = form.mode;
    form.error = '';
    const ok = await runAction(
      async () => {
        const next = await getDesktopApi().agentHost.request('saveMcpServer', {
          scope,
          workId: id,
          name: payload.name,
          mode,
          config: toPlain(payload.config)
        });
        drafts[scope] = undefined;
        return next;
      },
      message => {
        form.error = message;
      }
    );
    if (ok) form.open = false;
  }

  async function importServers(servers: ParsedImportServer[]) {
    const scope = level.value;
    const id = workId.value;
    const merged = mergeImportedMcpJson(savedJson.value, servers);
    if (!merged.ok) {
      importer.error = merged.error;
      return;
    }
    importer.error = '';
    const ok = await runAction(
      async () => {
        const next = await getDesktopApi().agentHost.request('saveMcpConfig', {
          scope,
          workId: id,
          json: merged.json
        });
        drafts[scope] = undefined;
        return next;
      },
      message => {
        importer.error = message;
      }
    );
    if (ok) importer.open = false;
  }

  function requestDelete(server: ManagedMcpServerView) {
    removal.target = server;
    removal.open = true;
  }

  function confirmDelete() {
    const target = removal.target;
    if (!target) return;
    const scope = target.definedIn;
    const id = workId.value;
    void runAction(async () => {
      const next = await getDesktopApi().agentHost.request('deleteMcpServer', {
        scope,
        workId: id,
        name: target.name
      });
      drafts[scope] = undefined;
      removal.target = null;
      return next;
    });
  }

  function resetWorkOverride(server: ManagedMcpServerView) {
    const id = creation.workId;
    if (!id) return;
    void runAction(async () => {
      const next = await getDesktopApi().agentHost.request('resetMcpWorkOverride', {
        workId: id,
        name: server.name
      });
      drafts.work = undefined;
      return next;
    });
  }

  function saveRawJson() {
    const scope = level.value;
    const id = workId.value;
    const json = draft.value;
    void runAction(async () => {
      const next = await getDesktopApi().agentHost.request('saveMcpConfig', { scope, workId: id, json });
      // 回执只确认送出的文本；保存期间继续输入的内容保留为新的未保存修改。
      if (drafts[scope] === json) drafts[scope] = undefined;
      return next;
    });
  }

  function patchServer(server: ManagedMcpServerView, change: { enabled?: boolean; exposure?: McpSelectableExposure }) {
    const targetScope = level.value;
    const id = workId.value;
    void runAction(() =>
      getDesktopApi().agentHost.request('patchMcpServer', { targetScope, workId: id, name: server.name, ...change })
    );
  }

  function runServerAction(
    method: 'reconnectMcpServer' | 'cancelMcpSignIn' | 'signOutMcpServer',
    server: ManagedMcpServerView
  ) {
    const id = workId.value;
    void runAction(() => getDesktopApi().agentHost.request(method, { workId: id, name: server.name }));
  }

  function signIn(server: ManagedMcpServerView) {
    const id = workId.value;
    void runAction(
      async () =>
        (await getDesktopApi().agentHost.request('startMcpSignIn', { workId: id, name: server.name })).snapshot
    );
  }

  function submitRedirect(server: ManagedMcpServerView, redirectUrl: string) {
    const id = workId.value;
    void runAction(() =>
      getDesktopApi().agentHost.request('submitMcpRedirectUrl', { workId: id, name: server.name, redirectUrl })
    );
  }

  return {
    level,
    levels,
    currentScopeLabel,
    snapshot,
    file,
    fileErrors,
    draft,
    dirty,
    jsonOpen,
    busy,
    error,
    globalServerNames,
    currentLevelDefinedNames,
    form,
    importer,
    removal,
    setLevel,
    refresh,
    discardRawDraft,
    saveRawJson,
    openCreateDialog,
    openEditDialog,
    editInGlobal,
    openImportDialog,
    fillFormFromImport,
    submitServer,
    importServers,
    requestDelete,
    confirmDelete,
    resetWorkOverride,
    patchServer,
    runServerAction,
    signIn,
    submitRedirect
  };
}

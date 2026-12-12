import { defineStore } from 'pinia';
import { onScopeDispose, ref, watch } from 'vue';

import type {
  CleanupFailure,
  ImportWorkPackageInput,
  Work,
  WorkImportResult,
  WorkPackageInfo,
  WorkSnapshot
} from '@chaptale/creation/contracts';

import { useCloudSyncStore } from '@/features/cloud-sync';
import { useNotificationStore } from '@/features/notifications';
import { getDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { requestCreation } from '../request';
import { useCreationStore } from '../store';

type PackageSource = { path: string; downloaded: boolean };
type ImportPreview = PackageSource & { info: WorkPackageInfo };

/** 作品包导出、导入与恢复；作品库与菜单栏共用。成功结果进通知中心，错误与同作品的选择框显示在作品库。 */
export const useWorkPackageStore = defineStore('creation-work-package', () => {
  const creation = useCreationStore();
  const error = ref('');
  const snapshots = ref<WorkSnapshot[]>([]);
  // 首次遇到同 ID 或来源发生变化时，由作者决定；目标与开关分开保存。
  const conflict = ref<(ImportPreview & { changed: boolean }) | null>(null);
  const conflictOpen = ref(false);

  function discardPackage(source: PackageSource) {
    if (source.downloaded) return useCloudSyncStore().discardDownload(source.path);
  }

  // 确认按钮先关弹窗，同一轮里 resolveConflict 取走目标；关窗后仍留着目标就是取消。
  watch(conflictOpen, open => {
    if (open || !conflict.value) return;
    const target = conflict.value;
    conflict.value = null;
    void discardPackage(target);
  });

  async function refreshSnapshots() {
    snapshots.value = await requestCreation('listWorkSnapshots', {});
  }
  // 永久删除作品时快照一并移走，作品列表变化时重读。
  const off = watch(
    [() => creation.connected, () => creation.works],
    ([connected]) => {
      if (connected) void refreshSnapshots().catch(cause => (error.value = toErrorMessage(cause)));
    },
    { immediate: true }
  );
  onScopeDispose(off);

  /** 选择保存位置并导出，成功结果进通知中心；取消选择时不导出。 */
  async function exportWork(work: Work): Promise<void> {
    const path = await getDesktopApi().creation.selectPackageSavePath(work.title);
    if (!path) return;
    const { sessions } = await requestCreation('exportWorkPackage', { workId: work.id, path });
    // 会话历史常常占作品包的大头，写明包里带了几个会话。
    const description = sessions ? `含 ${sessions} 个与 Agent 的会话\n${path}` : path;
    useNotificationStore().success(`已导出《${work.title}》`, description);
  }

  async function run(action: () => Promise<void>) {
    error.value = '';
    try {
      await action();
    } catch (cause) {
      error.value = toErrorMessage(cause);
    }
  }

  function exportFromLibrary(work: Work) {
    return run(() => exportWork(work));
  }

  function notifyCleanupFailures(summary: string, failures?: CleanupFailure[]) {
    if (!failures?.length) return;
    const detail = failures.map(item => `${item.path}：${item.message}`).join('\n');
    useNotificationStore().error(`${summary}，但部分旧文件未能移入回收站`, detail);
  }

  async function install(target: ImportPreview, mode: ImportWorkPackageInput['mode']) {
    const { path, downloaded } = target;
    const { workId, version } = target.info.source;
    const request = () =>
      getDesktopApi().agentHost.request('importWorkPackage', {
        commandId: crypto.randomUUID(),
        path,
        mode,
        source: { workId, version }
      });
    let result: WorkImportResult | undefined;
    try {
      result = mode === 'overwrite' ? await creation.replaceWork(workId, request) : await request();
      if (!result) return;
      if ('reconfirm' in result) {
        conflict.value = { path, downloaded, info: result.reconfirm, changed: true };
        conflictOpen.value = true;
        return;
      }
      if (mode !== 'overwrite') await creation.refreshLibrary();
      const message = `已导入《${result.work.title}》`;
      useNotificationStore().success(message);
      notifyCleanupFailures(message, result.cleanupFailures);
      await refreshSnapshots();
    } finally {
      // 重新确认时，下载包由下一次决定接管。
      if (!result || 'work' in result) await discardPackage(target);
    }
  }

  /** 不给来源时让作者选作品包；云端恢复传入下载的临时包（导入后清理），本机备份传入原包（保留）。 */
  function chooseImport(picked?: PackageSource) {
    return run(async () => {
      const path = picked?.path ?? (await getDesktopApi().creation.selectPaths('import-package'))?.[0];
      if (!path) return;
      const source = { path, downloaded: picked?.downloaded ?? false };
      let info: WorkPackageInfo;
      try {
        info = await requestCreation('inspectWorkPackage', { path });
      } catch (cause) {
        await discardPackage(source);
        throw cause;
      }
      if (info.existingTitle === null) return install({ ...source, info }, 'add');
      conflict.value = { ...source, info, changed: false };
      conflictOpen.value = true;
    });
  }

  function resolveConflict(mode: ImportWorkPackageInput['mode']) {
    const target = conflict.value;
    conflict.value = null;
    conflictOpen.value = false;
    if (target) void run(() => install(target, mode));
  }

  function restoreSnapshot(workId: string) {
    return run(async () => {
      const restored = await creation.replaceWork(workId, () =>
        getDesktopApi().agentHost.request('restoreWorkSnapshot', { commandId: crypto.randomUUID(), workId })
      );
      if (!restored) return;
      const message = `已恢复《${restored.work.title}》导入前的版本`;
      useNotificationStore().success(message);
      notifyCleanupFailures(message, restored.cleanupFailures);
      await refreshSnapshots();
    });
  }

  return {
    error,
    snapshots,
    conflict,
    conflictOpen,
    exportWork,
    exportFromLibrary,
    chooseImport,
    resolveConflict,
    restoreSnapshot
  };
});

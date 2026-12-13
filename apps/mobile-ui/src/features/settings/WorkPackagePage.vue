<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';

import type { ImportWorkPackageInput, Work, WorkPackageInfo } from '@chaptale/creation/contracts';
import {
  hasFileChoices,
  incompletePackage,
  reviewWorkFiles,
  initialFileSelection,
  selectedWorkFiles,
  type WorkFileSelection,
  type WorkFileInventory
} from '@chaptale/creation/contracts';

import { getHost, getWorkPackageBridge, usePrefsStore } from '@/platform';
import { BottomSheet } from '@/shared';

import PackageFiles from './PackageFiles.vue';

interface PendingImport {
  path: string;
  info: WorkPackageInfo;
  changed: boolean;
  selection: WorkFileSelection;
  overwrite: boolean;
}

const props = defineProps<{
  works: Work[];
  activeWorkId: string | null;
  activeWorkDirty: boolean;
}>();

const emit = defineEmits<{
  notice: [message: string];
  imported: [payload: { work: Work; replaced: boolean }];
}>();

const prefs = usePrefsStore();

const busyAction = ref('');
const pendingImport = ref<PendingImport | null>(null);
const conflictSheetOpen = ref(false);
const pendingExport = ref<{ inventory: WorkFileInventory; selection: WorkFileSelection; title: string } | null>(null);
let resolveExport: (choice: string[] | undefined) => void;
function chooseExport(ok: boolean) {
  const target = pendingExport.value;
  if (!target) return;
  pendingExport.value = null;
  resolveExport(ok ? [...target.selection.include] : undefined);
}
let unmounted = false;

const busy = computed(() => busyAction.value !== '');
const orderedWorks = computed(() => {
  if (!props.activeWorkId) return props.works;
  const active = props.works.find(item => item.id === props.activeWorkId);
  if (!active) return props.works;
  return [active, ...props.works.filter(item => item.id !== props.activeWorkId)];
});

const overwriteDirtyWarning = computed(() =>
  Boolean(
    pendingImport.value &&
    pendingImport.value.info.existingTitle !== null &&
    pendingImport.value.info.work.id === props.activeWorkId &&
    props.activeWorkDirty
  )
);

function workKindLabel(kind: Work['kind']): string {
  return kind === 'script' ? '剧本' : '小说';
}

function formatSummary(info: WorkPackageInfo): string {
  const { manuscripts, resources, images } = info.summary;
  const parts = [`${manuscripts} 篇正文`, `${resources} 份资料`];
  if (images > 0) parts.push(`${images} 张图片`);
  return parts.join(' · ');
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function discardQuietly(path: string): Promise<void> {
  try {
    await getWorkPackageBridge().discardTempWorkPackage({ path });
  } catch {
    // 临时缓存清理失败不阻断已完成的业务提示。
  }
}

async function executeImport(target: PendingImport, mode: ImportWorkPackageInput['mode']): Promise<void> {
  const { path, info } = target;
  const { workId, version } = info.source;
  busyAction.value = 'import';
  emit('notice', '');
  try {
    const result = await getHost().agent.request('importWorkPackage', {
      commandId: crypto.randomUUID(),
      path,
      mode,
      source: { workId, version },
      selection: selectedWorkFiles(target.selection, mode === 'overwrite')
    });
    if ('reconfirm' in result) {
      if (unmounted) return;
      pendingImport.value = {
        path,
        info: result.reconfirm,
        changed: true,
        overwrite: false,
        selection: initialFileSelection(result.reconfirm)
      };
      conflictSheetOpen.value = true;
      return;
    }
    const replaced = mode === 'overwrite';
    const baseMessage =
      mode === 'copy'
        ? `已另存为副本《${result.work.title}》`
        : replaced
          ? `已覆盖导入《${result.work.title}》（已保留导入前快照）`
          : `已导入《${result.work.title}》`;
    const cleanupHint =
      result.cleanupFailures && result.cleanupFailures.length > 0
        ? `；有 ${result.cleanupFailures.length} 项旧目录未能自动清理`
        : '';
    const message = `${baseMessage}${cleanupHint}`;
    emit('notice', message);
    prefs.log(message);
    emit('imported', { work: result.work, replaced });
  } catch (error) {
    const message = `导入失败：${toErrorMessage(error)}`;
    emit('notice', message);
    prefs.log(message);
  } finally {
    if (!pendingImport.value) await discardQuietly(path);
    busyAction.value = '';
  }
}

async function pickAndImport(): Promise<void> {
  if (busy.value) return;
  busyAction.value = 'pick';
  emit('notice', '');

  let pickedPath: string | null = null;

  try {
    const picked = await getWorkPackageBridge().pickWorkPackage();
    if (picked.cancelled) return;
    pickedPath = picked.path;
    if (unmounted) return;
    const inspected = await getHost().creation.request('inspectWorkPackage', { path: picked.path });
    if (unmounted) return;
    if (!inspected.ok) {
      emit('notice', inspected.error.message);
      prefs.log(`作品包校验失败：${inspected.error.message}`);
      return;
    }

    const target = {
      path: picked.path,
      info: inspected.value,
      changed: false,
      overwrite: false,
      selection: initialFileSelection(inspected.value)
    };
    // 从这里起，确认弹层或执行中的导入负责释放临时包。
    pickedPath = null;
    if (target.info.existingTitle !== null || reviewWorkFiles(target.info)) {
      pendingImport.value = target;
      conflictSheetOpen.value = true;
      return;
    }
    await executeImport(target, 'add');
  } catch (error) {
    const message = `导入失败：${toErrorMessage(error)}`;
    emit('notice', message);
    prefs.log(message);
  } finally {
    if (pickedPath) await discardQuietly(pickedPath);
    if (busyAction.value === 'pick') busyAction.value = '';
  }
}

function handleConflictSheetToggle(open: boolean) {
  conflictSheetOpen.value = open;
  if (!open && pendingImport.value) {
    const cancelled = pendingImport.value;
    pendingImport.value = null;
    void discardQuietly(cancelled.path);
  }
}

function confirmConflictImport(mode: ImportWorkPackageInput['mode']) {
  const target = pendingImport.value;
  if (!target) return;
  // 先取出并清空待确认目标再关闭弹层，防止关闭回调误删临时文件。
  pendingImport.value = null;
  conflictSheetOpen.value = false;
  void executeImport(target, mode);
}

async function exportWork(work: Work, mode: 'save' | 'share'): Promise<void> {
  if (busy.value) return;
  busyAction.value = `${mode}:${work.id}`;
  emit('notice', '');

  let tempPath: string | null = null;
  let keepTempForShare = false;

  try {
    const checked = await getHost().creation.request('inspectWorkFiles', { workId: work.id });
    if (unmounted) return;
    if (!checked.ok) throw new Error(checked.error.message);
    let include: string[] = [];
    if (hasFileChoices(checked.value)) {
      const choice = Promise.withResolvers<string[] | undefined>();
      resolveExport = choice.resolve;
      pendingExport.value = { title: work.title, inventory: checked.value, selection: initialFileSelection() };
      const selected = await choice.promise;
      if (!selected || unmounted) return;
      include = selected;
    }
    const bridge = getWorkPackageBridge();
    const prepared = await bridge.prepareWorkPackageExport({ fileName: `${work.title}.chaptale` });
    tempPath = prepared.path;

    const exported = await getHost().creation.request('exportWorkPackage', {
      workId: work.id,
      include,
      path: prepared.path
    });
    if (!exported.ok) {
      emit('notice', exported.error.message);
      prefs.log(`导出失败：${exported.error.message}`);
      return;
    }

    if (mode === 'save') {
      const saved = await bridge.saveExportedWorkPackage({
        path: prepared.path,
        fileName: prepared.fileName
      });
      if (saved.cancelled) {
        emit('notice', `已取消保存《${work.title}》`);
        return;
      }
      const message = `已保存《${work.title}》作品包（含 ${exported.value.sessions} 个会话）`;
      emit('notice', message);
      prefs.log(message);
      return;
    }

    await bridge.shareWorkPackage({
      path: prepared.path,
      title: prepared.fileName
    });
    // 分享目标应用会异步读取 FileProvider 指向的临时文件，保留至后续自动清理。
    keepTempForShare = true;
    const message = `已调起系统分享《${work.title}》（含 ${exported.value.sessions} 个会话）`;
    emit('notice', message);
    prefs.log(message);
  } catch (error) {
    const message = `导出失败：${toErrorMessage(error)}`;
    emit('notice', message);
    prefs.log(message);
  } finally {
    if (tempPath && !keepTempForShare) {
      await discardQuietly(tempPath);
    }
    busyAction.value = '';
  }
}

onUnmounted(() => {
  unmounted = true;
  chooseExport(false);
  if (pendingImport.value) {
    const pending = pendingImport.value;
    pendingImport.value = null;
    void discardQuietly(pending.path);
  }
});
</script>

<template>
  <div class="settings-scroll">
    <div class="m-card section-card">
      <div class="section-head">
        <span class="i-mingcute-file-import-line size-5 accent-icon" aria-hidden="true" />
        <div class="section-meta">
          <h2 class="section-title">导入作品包</h2>
          <p class="section-desc">从设备选择 .chaptale 文件导入正文、资料、附件与会话历史，可与桌面端互通。</p>
        </div>
      </div>

      <button type="button" class="m-primary-btn action-full" :disabled="busy" @click="pickAndImport">
        <span class="i-mingcute-upload-2-line size-4" aria-hidden="true" />
        <span>{{ busyAction === 'pick' || busyAction === 'import' ? '正在导入…' : '选择 .chaptale 文件导入' }}</span>
      </button>
    </div>

    <div class="m-card section-card">
      <div class="section-head">
        <span class="i-mingcute-file-export-line size-5 accent-icon" aria-hidden="true" />
        <div class="section-meta">
          <h2 class="section-title">导出作品包</h2>
          <p class="section-desc">将作品打包为 .chaptale 文件，保存到本地文件夹或分享给其他设备。</p>
        </div>
      </div>

      <p v-if="orderedWorks.length === 0" class="empty-hint">还没有可导出的作品。</p>

      <div v-else class="work-list">
        <div v-for="work in orderedWorks" :key="work.id" class="work-item">
          <div class="work-info">
            <div class="work-title-row">
              <span class="work-title">{{ work.title }}</span>
              <span v-if="work.id === activeWorkId" class="active-badge">当前</span>
            </div>
            <span class="work-meta">{{ workKindLabel(work.kind) }}</span>
          </div>

          <div class="work-actions">
            <button type="button" class="m-secondary-btn work-btn" :disabled="busy" @click="exportWork(work, 'save')">
              <span class="i-mingcute-save-2-line size-4" aria-hidden="true" />
              <span>{{ busyAction === `save:${work.id}` ? '导出中…' : '保存文件' }}</span>
            </button>
            <button type="button" class="m-secondary-btn work-btn" :disabled="busy" @click="exportWork(work, 'share')">
              <span class="i-mingcute-share-2-line size-4" aria-hidden="true" />
              <span>{{ busyAction === `share:${work.id}` ? '打包中…' : '分享' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <BottomSheet
      :open="Boolean(pendingExport)"
      :title="'导出《' + pendingExport?.title + '》'"
      @update:open="!$event && chooseExport(false)"
    >
      <div v-if="pendingExport" class="conflict-body">
        <PackageFiles v-model="pendingExport.selection" :inventory="pendingExport.inventory" exporting />
        <button class="m-primary-btn" type="button" @click="chooseExport(true)">导出作品包</button>
        <button class="m-secondary-btn" type="button" @click="chooseExport(false)">取消</button>
      </div>
    </BottomSheet>
    <BottomSheet
      :open="conflictSheetOpen"
      :title="
        pendingImport?.changed
          ? '作品包或本机作品已变化，请重新确认'
          : pendingImport?.info.existingTitle === null
            ? '导入作品包'
            : '发现相同的作品 ID'
      "
      @update:open="handleConflictSheetToggle"
    >
      <div v-if="pendingImport" class="conflict-body">
        <div class="package-summary">
          <div class="summary-title">{{ pendingImport.info.work.title }}</div>
          <div class="summary-meta">
            {{ workKindLabel(pendingImport.info.work.kind) }} · {{ formatSummary(pendingImport.info) }} ·
            {{ incompletePackage(pendingImport.info.inventory) ? '作品包不完整' : '作品包完整' }}
          </div>
        </div>

        <p v-if="pendingImport.info.existingTitle !== null" class="conflict-desc">
          包内《{{ pendingImport.info.work.title }}》与本机《{{ pendingImport.info.existingTitle }}》的作品 ID
          相同。另存副本会保留两部作品。覆盖会替换本机作品，拒绝待接受修改，并保留导入前的快照。
        </p>
        <p v-else class="conflict-desc">将作为新作品导入。</p>

        <div v-if="overwriteDirtyWarning" class="m-notice is-warn conflict-warn" role="alert">
          当前正在编辑这部作品且有未保存改动，覆盖导入将丢弃未保存的本地编辑。
        </div>

        <template v-if="reviewWorkFiles(pendingImport.info)">
          <div v-if="pendingImport.info.existingTitle !== null" class="conflict-actions">
            <button
              type="button"
              class="m-secondary-btn"
              :aria-pressed="!pendingImport.overwrite"
              @click="pendingImport.overwrite = false"
            >
              保留副本
            </button>
            <button
              type="button"
              class="m-secondary-btn"
              :aria-pressed="pendingImport.overwrite"
              @click="pendingImport.overwrite = true"
            >
              覆盖原作品
            </button>
          </div>
          <PackageFiles
            v-model="pendingImport.selection"
            :inventory="pendingImport.info.inventory"
            :local="pendingImport.overwrite ? pendingImport.info.localUnlinked : undefined"
            :reusable="pendingImport.overwrite ? pendingImport.info.reusable : undefined"
          />
        </template>
        <div class="conflict-actions">
          <template v-if="pendingImport.info.existingTitle !== null && reviewWorkFiles(pendingImport.info)">
            <button
              type="button"
              :class="pendingImport.overwrite ? 'm-danger-btn' : 'm-primary-btn'"
              @click="confirmConflictImport(pendingImport.overwrite ? 'overwrite' : 'copy')"
            >
              {{ pendingImport.overwrite ? '确认覆盖' : '另存为副本' }}
            </button>
          </template>
          <template v-else-if="pendingImport.info.existingTitle !== null">
            <button type="button" class="m-primary-btn" @click="confirmConflictImport('copy')">另存为副本</button>
            <button type="button" class="m-danger-btn" @click="confirmConflictImport('overwrite')">覆盖原作品</button>
          </template>
          <button v-else type="button" class="m-primary-btn" @click="confirmConflictImport('add')">导入作品</button>
          <button type="button" class="m-secondary-btn" @click="handleConflictSheetToggle(false)">取消</button>
        </div>
      </div>
    </BottomSheet>
  </div>
</template>

<style lang="scss" scoped>
.settings-scroll {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  padding: 14px 14px max(28px, env(safe-area-inset-bottom));
}

.section-card {
  gap: 12px;
  padding: 14px;
}

.section-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.accent-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--primary-solid);
}

.section-meta {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 4px;
}

.section-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.section-desc {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 1.5;
}

.action-full {
  width: 100%;
}

.empty-hint {
  margin: 4px 0 0;
  color: var(--muted-foreground);
  font-size: 13px;
}

.work-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.work-item {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background: var(--surface);
}

.work-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.work-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.work-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 500;
}

.active-badge {
  flex-shrink: 0;
  padding: 2px 6px;
  border-radius: 6px;
  background: var(--secondary);
  color: var(--secondary-foreground);
  font-size: 11px;
  font-weight: 500;
}

.work-meta {
  color: var(--muted-foreground);
  font-size: 12px;
}

.work-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
}

.work-btn {
  min-height: 42px;
  padding: 0 12px;
  font-size: 13px;
}

.conflict-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 2px 6px;
}

.package-summary {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--border-subtle);
}

.summary-title {
  font-size: 15px;
  font-weight: 600;
}

.summary-meta {
  color: var(--muted-foreground);
  font-size: 12px;
}

.conflict-desc {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 13px;
  line-height: 1.5;
}

.conflict-warn {
  border-radius: 10px;
}

.conflict-actions [aria-pressed='true'] {
  color: var(--primary-solid);
  box-shadow: inset 0 0 0 1px currentColor;
}
.conflict-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>

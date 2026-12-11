import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import type {
  ImageAspectRatio,
  ImageGenerationReferenceInput,
  ImageGenerationSettingsSave,
  ImageGenerationSettingsView,
  ImageResolutionSize,
  ManualImageGenerationInput,
  SaveGeneratedImageInput,
  StagedGeneratedImage,
  TestImageProfileInput,
  TestImageProfileResult
} from '@chaptale/agent-host/protocol';
import type { Entry, ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import { useCreationStore } from '@/features/creation';
import { getDesktopApi, toErrorMessage } from '@/utils/desktop-api';

import { settingsViewToSave } from './constants';

/** 回填到手动生图面板的参数草稿（用于“以此参数再生成”）。 */
export interface ImageGenerationPrefill {
  prompt: string;
  negativePrompt?: string;
  profileId?: string;
  aspectRatio?: ImageAspectRatio;
  size?: ImageResolutionSize;
  seed?: number;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  denoisingStrength?: number;
  /** 源自资料树溯源或暂存区的可还原参考条目 ID。 */
  referenceEntryIds?: string[];
  /** 递增序号，供手动生图面板监听触发一次表单填充。 */
  version: number;
}

function toPlainManualInput(input: ManualImageGenerationInput): ManualImageGenerationInput {
  const references: ImageGenerationReferenceInput[] | undefined = input.references?.length
    ? input.references.map(refItem => {
        if (refItem.kind === 'bytes') {
          const copy = new Uint8Array(refItem.data.byteLength);
          copy.set(refItem.data);
          return {
            kind: 'bytes',
            name: refItem.name,
            ...(refItem.mimeType ? { mimeType: refItem.mimeType } : {}),
            data: copy
          };
        }
        return { ...refItem };
      })
    : undefined;
  return {
    requestId: input.requestId,
    workId: input.workId,
    ...(input.profileId ? { profileId: input.profileId } : {}),
    prompt: input.prompt,
    ...(input.negativePrompt?.trim() ? { negativePrompt: input.negativePrompt.trim() } : {}),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    ...(input.size ? { size: input.size } : {}),
    ...(typeof input.seed === 'number' && Number.isFinite(input.seed) ? { seed: input.seed } : {}),
    ...(typeof input.steps === 'number' && Number.isFinite(input.steps) ? { steps: input.steps } : {}),
    ...(typeof input.cfgScale === 'number' && Number.isFinite(input.cfgScale) ? { cfgScale: input.cfgScale } : {}),
    ...(input.samplerName?.trim() ? { samplerName: input.samplerName.trim() } : {}),
    ...(typeof input.denoisingStrength === 'number' && Number.isFinite(input.denoisingStrength)
      ? { denoisingStrength: input.denoisingStrength }
      : {}),
    ...(references ? { references } : {})
  };
}

/** 图像生成全局设置与按作品的手动生图暂存区状态；供设置页、对话卡片与手动生图面板共享。 */
export const useImageGenerationStore = defineStore('imageGeneration', () => {
  const creation = useCreationStore();

  const settings = ref<ImageGenerationSettingsView | null>(null);
  const loaded = ref(false);
  const loading = ref(false);
  const error = ref('');

  const stagedByWork = ref<Record<string, StagedGeneratedImage[]>>({});
  const stagedLoading = ref(false);
  const generatingWorkId = ref<string | null>(null);
  const activeRequestId = ref<string | null>(null);
  const prefill = ref<ImageGenerationPrefill | null>(null);

  const allowAgent = computed(() => settings.value?.allowAgent ?? false);
  const profiles = computed(() => settings.value?.profiles ?? []);
  const defaultProfile = computed(() => {
    const view = settings.value;
    if (!view || view.profiles.length === 0) return undefined;
    return view.profiles.find(item => item.id === view.defaultProfileId) ?? view.profiles[0];
  });
  const generating = computed(() => activeRequestId.value !== null);

  function applySettings(next: ImageGenerationSettingsView) {
    settings.value = next;
    loaded.value = true;
  }

  async function loadSettings(force = false): Promise<ImageGenerationSettingsView | null> {
    if (loaded.value && !force) return settings.value;
    loading.value = true;
    error.value = '';
    try {
      const view = await getDesktopApi().agentHost.request('getImageGenerationSettings', undefined);
      applySettings(view);
      return view;
    } catch (cause) {
      error.value = toErrorMessage(cause);
      return null;
    } finally {
      loading.value = false;
    }
  }

  async function saveSettings(payload: ImageGenerationSettingsSave): Promise<ImageGenerationSettingsView> {
    error.value = '';
    // 通过 JSON 序列化剥离外层与嵌套 Vue 响应式代理。
    const plain = JSON.parse(JSON.stringify(payload)) as ImageGenerationSettingsSave;
    const saved = await getDesktopApi().agentHost.request('saveImageGenerationSettings', plain);
    applySettings(saved);
    return saved;
  }

  async function setAllowAgent(enabled: boolean): Promise<ImageGenerationSettingsView> {
    const current = settings.value ?? (await loadSettings(true));
    const base: ImageGenerationSettingsSave = current
      ? settingsViewToSave(current)
      : { allowAgent: false, defaultProfileId: null, profiles: [] };
    return saveSettings({ ...base, allowAgent: enabled });
  }

  async function testProfile(input: TestImageProfileInput): Promise<TestImageProfileResult> {
    const plain = JSON.parse(JSON.stringify(input)) as TestImageProfileInput;
    return getDesktopApi().agentHost.request('testImageProfile', plain);
  }

  function stagedForWork(workId: string | null): StagedGeneratedImage[] {
    if (!workId) return [];
    return stagedByWork.value[workId] ?? [];
  }

  async function loadStaged(workId: string): Promise<StagedGeneratedImage[]> {
    stagedLoading.value = true;
    try {
      const items = await getDesktopApi().agentHost.request('listStagedImages', { workId });
      stagedByWork.value = { ...stagedByWork.value, [workId]: items };
      return items;
    } finally {
      stagedLoading.value = false;
    }
  }

  function handleStagedChanged(workId: string) {
    if (workId in stagedByWork.value || creation.workId === workId) {
      void loadStaged(workId).catch(() => undefined);
    }
  }

  async function generateManual(input: Omit<ManualImageGenerationInput, 'requestId'>): Promise<StagedGeneratedImage[]> {
    if (activeRequestId.value) throw new Error('已有生图任务正在进行中');
    const requestId = crypto.randomUUID();
    activeRequestId.value = requestId;
    generatingWorkId.value = input.workId;
    error.value = '';
    try {
      const created = await getDesktopApi().agentHost.request(
        'generateImageManual',
        toPlainManualInput({ ...input, requestId })
      );
      await loadStaged(input.workId).catch(() => undefined);
      return created;
    } finally {
      if (activeRequestId.value === requestId) {
        activeRequestId.value = null;
        generatingWorkId.value = null;
      }
    }
  }

  async function cancelGeneration(): Promise<boolean> {
    const requestId = activeRequestId.value;
    if (!requestId) return false;
    return getDesktopApi().agentHost.request('cancelImageGeneration', { requestId });
  }

  async function deleteStaged(workId: string, imageId: string): Promise<boolean> {
    const removed = await getDesktopApi().agentHost.request('deleteStagedImage', { workId, imageId });
    if (removed) {
      const current = stagedByWork.value[workId] ?? [];
      stagedByWork.value = { ...stagedByWork.value, [workId]: current.filter(item => item.id !== imageId) };
    }
    return removed;
  }

  async function clearUnarchived(workId: string): Promise<number> {
    const count = await getDesktopApi().agentHost.request('clearUnarchivedStagedImages', { workId });
    await loadStaged(workId).catch(() => undefined);
    return count;
  }

  /** 将暂存区或会话附件中的生成图归档到作品资料树，并立即刷新当前作品目录树。 */
  async function saveToResources(input: Omit<SaveGeneratedImageInput, 'commandId'>): Promise<Entry> {
    const payload: SaveGeneratedImageInput = {
      commandId: crypto.randomUUID(),
      workId: input.workId,
      parentId: input.parentId,
      fileName: input.fileName.trim(),
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      source: { ...input.source }
    };
    const entry = await getDesktopApi().agentHost.request('saveGeneratedImage', payload);
    if (creation.workId === input.workId) {
      await creation.refreshEntries().catch(() => undefined);
    }
    if (input.source.kind === 'staged') {
      await loadStaged(input.workId).catch(() => undefined);
    }
    return entry;
  }

  /** 把溯源记录写入预填槽位，供手动生图面板读取并一键复用参数。 */
  function requestPrefillFromGeneration(generation: ImageGenerationRecordInput) {
    const aspectRatio = generation.aspectRatio as ImageAspectRatio | null;
    const size = generation.size as ImageResolutionSize | null;
    const referenceEntryIds = generation.references
      .filter((item): item is typeof item & { entryId: string } => item.kind === 'entry' && Boolean(item.entryId))
      .map(item => item.entryId);
    prefill.value = {
      prompt: generation.prompt,
      ...(generation.negativePrompt ? { negativePrompt: generation.negativePrompt } : {}),
      ...(generation.params?.profileId ? { profileId: generation.params.profileId } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(size ? { size } : {}),
      ...(generation.params?.seed !== undefined ? { seed: generation.params.seed } : {}),
      ...(generation.params?.steps !== undefined ? { steps: generation.params.steps } : {}),
      ...(generation.params?.cfgScale !== undefined ? { cfgScale: generation.params.cfgScale } : {}),
      ...(generation.params?.samplerName ? { samplerName: generation.params.samplerName } : {}),
      ...(generation.params?.denoisingStrength !== undefined
        ? { denoisingStrength: generation.params.denoisingStrength }
        : {}),
      ...(referenceEntryIds.length > 0 ? { referenceEntryIds } : {}),
      version: (prefill.value?.version ?? 0) + 1
    };
  }

  return {
    settings,
    loaded,
    loading,
    error,
    allowAgent,
    profiles,
    defaultProfile,
    stagedByWork,
    stagedLoading,
    generating,
    generatingWorkId,
    activeRequestId,
    prefill,
    applySettings,
    loadSettings,
    saveSettings,
    setAllowAgent,
    testProfile,
    stagedForWork,
    loadStaged,
    handleStagedChanged,
    generateManual,
    cancelGeneration,
    deleteStaged,
    clearUnarchived,
    saveToResources,
    requestPrefillFromGeneration
  };
});

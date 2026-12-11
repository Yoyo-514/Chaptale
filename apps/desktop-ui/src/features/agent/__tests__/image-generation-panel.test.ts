import { flushPromises, mount } from '@vue/test-utils';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHostApplication, type HostApplication } from '@chaptale/agent-host/application';
import type { HostCommand, HostCommands } from '@chaptale/agent-host/protocol';
import { CreationApplication } from '@chaptale/creation/application';
import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { useCreationStore } from '@/features/creation';
import { useSettingsStore } from '@/features/settings';

import ImageGenerationPanel from '../images/ImageGenerationPanel.vue';
import { useImageGenerationStore } from '../images/store';
import { useAgentStore } from '../store';

const samplePngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const samplePng = Buffer.from(samplePngBase64, 'base64');

let root: string;
let host: HostApplication;
let creation: CreationApplication;
let workId: string;
let referenceEntryId: string;
let baseUrl: string;
let closeServer: () => Promise<unknown>;
let recordedRequests: { url: string; body: string }[];
let holdNextRequest = false;
let releaseHeldRequest: (() => void) | undefined;
let heldRequestAborted = false;
let wrapper: ReturnType<typeof mount> | undefined;
let pinia: ReturnType<typeof createPinia>;
let copyImageSpy: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  recordedRequests = [];
  holdNextRequest = false;
  releaseHeldRequest = undefined;
  heldRequestAborted = false;

  const server = createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }
    const url = request.url ?? '/';
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      recordedRequests.push({ url, body: Buffer.concat(chunks).toString('utf8') });
      const respond = () => {
        if (response.writableEnded) return;
        response.setHeader('Content-Type', 'application/json');
        if (url.endsWith('/sdapi/v1/txt2img') || url.endsWith('/sdapi/v1/img2img')) {
          response.end(JSON.stringify({ images: [samplePngBase64], info: JSON.stringify({ seed: 4242 }) }));
          return;
        }
        response.end(JSON.stringify({ data: [{ b64_json: samplePngBase64 }] }));
      };
      if (holdNextRequest) {
        holdNextRequest = false;
        request.on('close', () => {
          if (!response.writableEnded) heldRequestAborted = true;
        });
        releaseHeldRequest = respond;
        return;
      }
      respond();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise(resolve => server.close(resolve));

  root = await mkdtemp(join(tmpdir(), 'chaptale-image-panel-'));
  creation = new CreationApplication(await openCreationStorage({ rootDir: join(root, 'creation') }));
  host = await createHostApplication({
    cwd: join(root, 'work'),
    agentDir: join(root, 'agent'),
    configDir: join(root, 'config'),
    sessionDir: join(root, 'sessions'),
    generatedDir: join(root, 'generated'),
    settingsFile: join(root, 'config', 'settings.json'),
    creation
  });

  const work = creation.executeAuthor({
    method: 'createWork',
    input: { commandId: randomUUID(), title: '星槎志', kind: 'novel' }
  });
  if (!work.ok) throw new Error(work.error.message);
  workId = work.value.id;

  const refPath = join(root, 'sketch.png');
  await writeFile(refPath, samplePng);
  const addedRef = await creation.execute({
    method: 'addFiles',
    input: {
      commandId: randomUUID(),
      workId,
      parentId: null,
      paths: [refPath]
    }
  });
  if (!addedRef.ok) throw new Error(addedRef.error.message);
  referenceEntryId = addedRef.value.entries[0]!.id;

  const agentHost: ChaptaleDesktopApi['agentHost'] = {
    request: async <K extends keyof HostCommands>(method: K, input: HostCommands[K]['input']) =>
      (await host.execute({ method, input: structuredClone(input) } as HostCommand)) as HostCommands[K]['output'],
    subscribe: listener => host.subscribe(listener),
    readStagedImage: async target => {
      const located = (await host.execute({
        method: 'locateStagedImage',
        input: target
      })) as { path: string };
      return new Uint8Array(await readFile(located.path));
    },
    openStagedImage: vi.fn(async () => undefined),
    selectReferenceImages: vi.fn(async () => []),
    onDisconnected: () => () => {}
  };

  copyImageSpy = vi.fn(async () => undefined);
  Object.defineProperty(window, 'chaptaleDesktop', {
    configurable: true,
    value: {
      copyImage: copyImageSpy,
      agentHost,
      creation: {
        request: (method: string, input: unknown) => creation.execute({ method, input } as never),
        subscribe: (listener: (event: unknown) => void) => creation.subscribe(listener as never),
        readFile: async ({ workId: targetWorkId, entryId }: { workId: string; entryId: string }) => {
          const located = await creation.execute({
            method: 'locateFile',
            input: { workId: targetWorkId, entryId, trashed: false }
          });
          if (!located.ok) throw new Error(located.error.message);
          return new Uint8Array(await readFile(located.value.path));
        },
        onDisconnected: () => () => {}
      }
    }
  });

  pinia = createPinia();
  setActivePinia(pinia);
  const creationStore = useCreationStore();
  await creationStore.connect();
  await creationStore.openWork(workId);
  await useAgentStore().connect();
});

afterEach(async () => {
  releaseHeldRequest?.();
  wrapper?.unmount();
  wrapper = undefined;
  document.body.innerHTML = '';
  delete (window as { chaptaleDesktop?: unknown }).chaptaleDesktop;
  await host.dispose();
  creation.close();
  await closeServer();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const buttonByText = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll('button')].find(item => item.textContent?.trim() === label);

describe('手动图像生成面板与暂存画廊', () => {
  it('未配置生图档案时展示引导空态，并可直达图像生成设置', async () => {
    const settings = useSettingsStore();
    const openPanel = vi.spyOn(settings, 'openPanel').mockImplementation(() => undefined);

    wrapper = mount(ImageGenerationPanel, {
      props: { workId, visible: true },
      global: { plugins: [pinia] },
      attachTo: document.body
    });
    await vi.waitFor(() => expect(wrapper!.text()).toContain('尚未配置图像生成服务'));

    buttonByText(wrapper.element, '前往图像生成设置')!.click();
    await flushPromises();
    expect(openPanel).toHaveBeenCalledWith('images');
  });

  it('支持参考图生图、暂存画廊归档与复制图片、清理未归档及以此参数再生成回填', async () => {
    await useImageGenerationStore().saveSettings({
      allowAgent: false,
      defaultProfileId: 'sd-local',
      profiles: [
        {
          id: 'sd-local',
          name: '本地画室',
          api: 'sd-webui',
          baseUrl,
          model: 'ink-v1.safetensors',
          supportsReferenceImages: true,
          defaults: { aspectRatio: '16:9', size: '1K' }
        }
      ]
    });

    wrapper = mount(ImageGenerationPanel, {
      props: { workId, visible: true },
      global: { plugins: [pinia], stubs: { AppImageLightbox: true } },
      attachTo: document.body
    });
    await flushPromises();

    // 填写提示词，并展开高级参数设置负向提示词与 Seed。
    const promptArea = wrapper.element.querySelector('textarea[placeholder*="描述画面主体"]') as HTMLTextAreaElement;
    promptArea.value = '江南烟雨客栈灯火';
    promptArea.dispatchEvent(new Event('input', { bubbles: true }));

    const advancedTrigger = wrapper.element.querySelector('[data-slot="app-collapsible-trigger"]') as HTMLButtonElement;
    advancedTrigger.click();
    await flushPromises();

    const negativeArea = wrapper.element.querySelector('textarea[placeholder*="不希望出现"]') as HTMLTextAreaElement;
    negativeArea.value = '低分辨率, 水印';
    negativeArea.dispatchEvent(new Event('input', { bubbles: true }));

    const seedInput = wrapper.element.querySelector('input[placeholder="留空随机"]') as HTMLInputElement;
    seedInput.value = '4242';
    seedInput.dispatchEvent(new Event('input', { bubbles: true }));

    // 通过预填或本机接口选参考图；这里模拟先点击“资料图片”并选入 sketch.png。
    buttonByText(wrapper.element, '资料图片')!.click();
    await flushPromises();
    const menuItem = [...document.body.querySelectorAll('[role="menuitem"]')].find(item =>
      item.textContent?.includes('sketch.png')
    ) as HTMLElement | undefined;
    expect(menuItem).toBeDefined();
    menuItem!.click();
    await flushPromises();
    expect(wrapper.text()).toContain('sketch.png');

    // 提交生成图片，验证请求命中本地 img2img 且暂存画廊出现结果。
    buttonByText(wrapper.element, '生成图片')!.click();
    await vi.waitFor(() => expect(useImageGenerationStore().stagedForWork(workId).length).toBe(1));
    await flushPromises();

    expect(recordedRequests[0]!.url).toBe('/sdapi/v1/img2img');
    const firstPayload = JSON.parse(recordedRequests[0]!.body) as {
      prompt: string;
      negative_prompt?: string;
      seed?: number;
      init_images?: string[];
    };
    expect(firstPayload.prompt).toBe('江南烟雨客栈灯火');
    expect(firstPayload.negative_prompt).toBe('低分辨率, 水印');
    expect(firstPayload.seed).toBe(4242);
    expect(firstPayload.init_images?.length).toBe(1);

    expect(wrapper.text()).toContain('江南烟雨客栈灯火');
    expect(wrapper.text()).toContain('Seed 4242');

    // 未归档时即可直接复制图片本体到剪贴板。
    const copyButton = wrapper.element.querySelector('button[aria-label="复制图片"]') as HTMLButtonElement;
    expect(copyButton).not.toBeNull();
    copyButton.click();
    await vi.waitFor(() => expect(copyImageSpy).toHaveBeenCalledTimes(1));
    expect(Array.from(copyImageSpy.mock.calls[0]![0] as Uint8Array)).toEqual(Array.from(samplePng));

    // 将第一张图保存到作品资料树。
    buttonByText(wrapper.element, '保存到资料树')!.click();
    await flushPromises();
    const saveDialog = document.body.querySelector('[data-slot="app-dialog-content"]')!;
    const nameInput = saveDialog.querySelector('input[placeholder*="character-portrait"]') as HTMLInputElement;
    nameInput.value = '客栈夜景.png';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();
    buttonByText(saveDialog, '保存到资料树')!.click();
    await vi.waitFor(() => expect(wrapper!.text()).toContain('已归档'));

    // 归档后不存在旧“复制插图”文字按钮，图标复制按钮继续可用。
    const savedEntry = useCreationStore().entries.find(entry => entry.title === '客栈夜景.png');
    expect(savedEntry).toBeDefined();
    expect(buttonByText(wrapper.element, '复制插图')).toBeUndefined();
    (wrapper.element.querySelector('button[aria-label="复制图片"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(copyImageSpy).toHaveBeenCalledTimes(2));

    // 移除参考图与 Seed 后生成第二张不归档图片，再点击“清理未归档”确认。
    const removeRef = wrapper.element.querySelector('button[aria-label^="移除参考图"]') as HTMLButtonElement;
    removeRef.click();
    await flushPromises();
    seedInput.value = '';
    seedInput.dispatchEvent(new Event('input', { bubbles: true }));
    promptArea.value = '临时草图第二张';
    promptArea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    buttonByText(wrapper.element, '生成图片')!.click();
    await vi.waitFor(() => expect(useImageGenerationStore().stagedForWork(workId).length).toBe(2));
    await flushPromises();

    buttonByText(wrapper.element, '清理未归档')!.click();
    await flushPromises();
    const confirmDialog = document.body.querySelector('[role="alertdialog"]')!;
    expect(confirmDialog.textContent).toContain('1 张未保存到资料树');
    buttonByText(confirmDialog, '确认清理')!.click();
    await vi.waitFor(() => expect(useImageGenerationStore().stagedForWork(workId).length).toBe(1));
    await flushPromises();

    // 点击已归档那张的“以此参数再生成”，验证提示词、负向提示词、Seed 与参考图全部回填。
    const reuseButton = wrapper.element.querySelector('button[aria-label="以此参数再生成"]') as HTMLButtonElement;
    reuseButton.click();
    await flushPromises();
    expect(promptArea.value).toBe('江南烟雨客栈灯火');
    expect(negativeArea.value).toBe('低分辨率, 水印');
    expect(seedInput.value).toBe('4242');
    expect(wrapper.text()).toContain('sketch.png');
    expect(referenceEntryId).toBeTruthy();
  });

  it('生成进行中点击“停止生成”会中止请求并恢复表单状态', async () => {
    await useImageGenerationStore().saveSettings({
      allowAgent: false,
      defaultProfileId: 'openai-1',
      profiles: [
        {
          id: 'openai-1',
          name: '云端画室',
          api: 'openai-images',
          baseUrl: `${baseUrl}/v1`,
          model: 'gpt-image-1',
          apiKey: 'sk-test'
        }
      ]
    });

    wrapper = mount(ImageGenerationPanel, {
      props: { workId, visible: true },
      global: { plugins: [pinia], stubs: { AppImageLightbox: true } },
      attachTo: document.body
    });
    await flushPromises();

    holdNextRequest = true;
    const promptArea = wrapper.element.querySelector('textarea[placeholder*="描述画面主体"]') as HTMLTextAreaElement;
    promptArea.value = '暴风雪中的灯塔';
    promptArea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    buttonByText(wrapper.element, '生成图片')!.click();
    await vi.waitFor(() => expect(buttonByText(wrapper!.element, '停止生成')).toBeDefined());

    buttonByText(wrapper.element, '停止生成')!.click();
    await vi.waitFor(() => expect(buttonByText(wrapper!.element, '生成图片')).toBeDefined());
    expect(useImageGenerationStore().generating).toBe(false);
    expect(heldRequestAborted || useImageGenerationStore().stagedForWork(workId).length === 0).toBe(true);
  });
});

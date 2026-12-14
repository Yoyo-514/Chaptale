import { flushPromises, mount } from '@vue/test-utils';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHostApplication, type HostApplication } from '@chaptale/agent-host/application';
import {
  generateImageToolName,
  type HostCommand,
  type HostCommands,
  type ImageGenerationSettingsView,
  type SessionGeneratedImage,
  type SessionView
} from '@chaptale/agent-host/protocol';
import { CreationApplication } from '@chaptale/creation/application';
import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { useCreationStore } from '@/features/creation';
import { SettingsSidebar, useSettingsStore } from '@/features/settings';

import GeneratedImagesCard from '../components/GeneratedImagesCard.vue';
import SessionSettings from '../components/SessionSettings.vue';
import { useImageGenerationStore } from '../images/store';
import ImageGenerationSettings from '../settings/ImageGenerationSettings.vue';
import { useAgentStore } from '../store';
import { buildTranscript, summarizeTools } from '../transcript';
import { mountMessageList } from './mount-message-list';

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let root: string;
let host: HostApplication;
let creation: CreationApplication;
let workId: string;
let resourceDirId: string;
let baseUrl: string;
let requestedPaths: string[];
let closeServer: () => Promise<unknown>;
let wrapper: ReturnType<typeof mount> | undefined;
let pinia: ReturnType<typeof createPinia>;

let copyImageSpy: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  requestedPaths = [];
  const server = createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }
    const url = request.url ?? '/';
    requestedPaths.push(`${request.method} ${url}`);
    response.setHeader('Content-Type', 'application/json');
    if (url.endsWith('/models')) {
      response.end(JSON.stringify({ data: [{ id: 'gpt-image-1' }] }));
      return;
    }
    if (url.endsWith('/sdapi/v1/sd-models')) {
      response.end(JSON.stringify([{ title: 'anime-v3.safetensors' }, { title: 'ink-wash.safetensors' }]));
      return;
    }
    response.writeHead(404).end(JSON.stringify({ error: { message: 'unexpected endpoint' } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise(resolve => server.close(resolve));

  root = await mkdtemp(join(tmpdir(), 'chaptale-image-ui-'));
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
    input: { commandId: randomUUID(), title: '云海录', kind: 'novel' }
  });
  if (!work.ok) throw new Error(work.error.message);
  workId = work.value.id;

  const dir = creation.executeAuthor({
    method: 'createEntry',
    input: {
      commandId: randomUUID(),
      workId,
      parentId: null,
      section: 'resource',
      kind: 'directory',
      title: '人物立绘'
    }
  });
  if (!dir.ok) throw new Error(dir.error.message);
  resourceDirId = dir.value.id;

  const agentHost: ChaptaleDesktopApi['agentHost'] = {
    request: async <K extends keyof HostCommands>(method: K, input: HostCommands[K]['input']) =>
      (await host.execute({ method, input: structuredClone(input) } as HostCommand)) as HostCommands[K]['output'],
    subscribe: listener => host.subscribe(listener),
    readAttachment: async target => {
      const located = (await host.execute({
        method: 'locateAttachment',
        input: target
      })) as { path: string };
      return new Uint8Array(await readFile(located.path));
    },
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

describe('图像生成设置页、会话开关与对话结果卡片', () => {
  it('设置页支持切换全局 Agent 开关、测试连接并保存脱敏档案', async () => {
    const sidebar = mount(SettingsSidebar);
    await sidebar
      .findAll('button')
      .find(item => item.text().includes('图像生成'))!
      .trigger('click');
    expect(useSettingsStore().activeSection).toBe('images');
    sidebar.unmount();

    const page = mount(ImageGenerationSettings, { attachTo: document.body });
    wrapper = page;
    await vi.waitFor(() => expect(buttonByText(page.element, '保存')?.disabled).toBe(false));

    // 默认关闭全局 Agent 生图；点击开关后立即落盘。
    const toggle = page.get('button[aria-label="允许 Agent 在对话中自动生图"]');
    expect(toggle.attributes('data-state')).toBe('unchecked');
    await toggle.trigger('click');
    await vi.waitFor(() => expect(useImageGenerationStore().allowAgent).toBe(true));
    const afterToggle = (await host.execute({
      method: 'getImageGenerationSettings',
      input: undefined
    })) as ImageGenerationSettingsView;
    expect(afterToggle.allowAgent).toBe(true);

    // 填写 OpenAI Images 档案并先测连通性（不触发计费生图端点）。
    await page.get('input[placeholder^="例如 角色立绘"]').setValue('主力插画');
    await page.get('input[type="url"]').setValue(`${baseUrl}/v1`);
    await page.get('input[type="password"]').setValue('sk-img-secret');
    await page.get('input[placeholder^="例如 gpt-image-1"]').setValue('gpt-image-1');

    buttonByText(page.element, '测试连接')!.click();
    await vi.waitFor(() => expect(page.get('[role="status"]').text()).toContain('连接'));
    expect(requestedPaths).toEqual(['GET /v1/models']);

    // 提交保存：密钥不回显且成为默认档案。
    await page.get('form').trigger('submit');
    await vi.waitFor(() => expect(page.get('[role="status"]').text()).toBe('生图档案已保存。'));
    const keyInput = page.get('input[type="password"]').element as HTMLInputElement;
    expect(keyInput.value).toBe('');
    expect(keyInput.placeholder).toBe('已保存，留空保持不变');

    const saved = (await host.execute({
      method: 'getImageGenerationSettings',
      input: undefined
    })) as ImageGenerationSettingsView;
    expect(saved.profiles).toHaveLength(1);
    expect(saved.defaultProfileId).toBe(saved.profiles[0]!.id);
    expect(saved.profiles[0]).toMatchObject({
      name: '主力插画',
      api: 'openai-images',
      baseUrl: `${baseUrl}/v1`,
      model: 'gpt-image-1',
      hasApiKey: true
    });
    await page.get('input[placeholder^="例如 角色立绘"]').setValue('封面');
    expect(page.find('footer [role="status"]').exists()).toBe(false);
  });

  it('生图档案更换服务后，保存时只转用勾选的密钥，不带旧请求头', async () => {
    await host.execute({
      method: 'saveImageGenerationSettings',
      input: {
        allowAgent: false,
        defaultProfileId: 'image',
        profiles: [
          {
            id: 'image',
            name: '插画',
            api: 'openai-images',
            baseUrl,
            model: 'image',
            headers: { 'X-Team': 'old' },
            apiKey: 'saved'
          }
        ]
      }
    });
    const page = mount(ImageGenerationSettings, { attachTo: document.body });
    wrapper = page;
    await vi.waitFor(() => expect(buttonByText(page.element, '保存')?.disabled).toBe(false));
    await page.get('input[type="url"]').setValue('https://new.invalid');
    await page.get('[aria-label="继续使用原密钥"]').trigger('click');
    await page.get('form').trigger('submit');
    await vi.waitFor(() => expect(page.text()).toContain('生图档案已保存'));
    const { profiles } = (await host.execute({
      method: 'getImageGenerationSettings',
      input: undefined
    })) as ImageGenerationSettingsView;
    expect(profiles[0]).toMatchObject({ baseUrl: 'https://new.invalid', hasApiKey: true });
    expect(profiles[0]?.headers).toBeUndefined();
  });

  it('会话设置展示三态 Agent 生图策略并向宿主提交覆写命令', async () => {
    await host.execute({
      method: 'saveImageGenerationSettings',
      input: { allowAgent: true, defaultProfileId: null, profiles: [] }
    });
    const agent = useAgentStore();
    const requestSpy = vi.spyOn(window.chaptaleDesktop!.agentHost, 'request');
    agent.activeId = 'live-1';
    agent.state = {
      cursor: 1,
      tools: [],
      models: [],
      approvals: [],
      sessions: [
        {
          id: 'live-1',
          sessionId: 'sess-1',
          file: 'sess-1.jsonl',
          workId,
          running: false,
          compacting: false,
          instructions: [],
          mode: 'review',
          imageGenerationEnabled: null,
          messages: []
        }
      ],
      settings: {
        defaultInstructions: [],
        editorInstructions: [],
        lastEditorModel: null,
        namedInstructions: [],
        defaultMode: 'review',
        lastModel: null,
        toolPermissions: []
      }
    };

    const page = mount(SessionSettings, { attachTo: document.body });
    wrapper = page;
    await vi.waitFor(() => expect(page.text()).toContain('跟随全局（当前：已开启）'));

    await agent.setSessionImageGeneration(false);
    expect(requestSpy).toHaveBeenCalledWith('setSessionImageGeneration', { id: 'live-1', enabled: false });
  });

  it('对话内生成图片工具摘要计数准确，并可预览与保存到作品资料树留存溯源', async () => {
    const generated: SessionGeneratedImage = {
      attachmentId: 'gen-att-1',
      fileName: 'hero-scene.png',
      mimeType: 'image/png',
      size: samplePng.byteLength,
      generation: {
        prompt: '青瓦古镇雨夜灯笼',
        negativePrompt: '模糊, 水印',
        provider: 'openai-images',
        model: 'gpt-image-1',
        aspectRatio: '16:9',
        size: '2K',
        params: { seed: 42, profileName: '主力插画' },
        references: [{ kind: 'local_file', label: '参考线稿.png' }],
        source: 'agent',
        sourceSessionId: 'sess-img-1',
        usage: null,
        createdAt: Date.now()
      }
    };

    // 1. 验证 transcript 摘要与张数汇总。
    const items = buildTranscript([
      {
        role: 'assistant',
        text: '已经为你画好了场景图。',
        thinking: '',
        tools: [{ id: 'tc-1', name: generateImageToolName, input: { prompt: '青瓦古镇雨夜灯笼' } }]
      },
      {
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: generateImageToolName,
        text: '已生成 1 张图片',
        thinking: '',
        tools: [],
        toolInfo: { generatedImages: [generated] }
      }
    ]);
    const assistant = items[0]!;
    expect(assistant.kind).toBe('assistant');
    if (assistant.kind === 'assistant') {
      expect(summarizeTools(assistant.tools)).toBe('生成图片 1 张');
      expect(assistant.tools[0]!.summary).toBe('生成了 1 张图片“青瓦古镇雨夜灯笼” · gpt-image-1');
    }

    // 2. 验证 MessageList 自动呈现对话内生图卡片与展开参数详情。
    const fakeSession: SessionView = {
      id: 'handle-1',
      sessionId: 'sess-img-1',
      file: join(root, 'sessions', 'sess-img-1.jsonl'),
      workId,
      running: false,
      compacting: false,
      instructions: [],
      mode: 'review',
      messages: [
        {
          role: 'assistant',
          text: '已经为你画好了场景图。',
          thinking: '',
          tools: [{ id: 'tc-1', name: generateImageToolName, input: { prompt: '青瓦古镇雨夜灯笼' } }]
        },
        {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: generateImageToolName,
          text: '已生成 1 张图片',
          thinking: '',
          tools: [],
          toolInfo: { generatedImages: [generated] }
        }
      ]
    };

    // 把测试图片落盘到假附件路径，并覆盖 readAttachment 与 saveGeneratedImage 走真实资料树写入。
    const attachmentDir = join(root, 'fake-attachments');
    await mkdir(attachmentDir, { recursive: true });
    const attachmentPath = join(attachmentDir, 'hero-scene.png');
    await writeFile(attachmentPath, samplePng);

    const originalRequest = window.chaptaleDesktop!.agentHost.request;
    window.chaptaleDesktop!.agentHost.readAttachment = vi.fn(async () => new Uint8Array(samplePng));
    window.chaptaleDesktop!.agentHost.request = vi.fn(async (method, input) => {
      if (method === 'saveGeneratedImage') {
        const req = input as HostCommands['saveGeneratedImage']['input'];
        const added = await creation.addGeneratedImageFile({
          commandId: req.commandId,
          workId: req.workId,
          parentId: req.parentId,
          sourcePath: attachmentPath,
          fileName: req.fileName,
          ...(req.title ? { title: req.title } : {}),
          imageGeneration: generated.generation
        });
        if (!added.ok) throw new Error(added.error.message);
        return added.value;
      }
      return originalRequest(method as never, input as never);
    }) as typeof originalRequest;

    const listWrapper = mountMessageList({
      props: { session: fakeSession, approvals: [], outgoing: [] },
      global: { plugins: [pinia], stubs: { AppImageLightbox: true } }
    });
    wrapper = listWrapper;
    await flushPromises();

    const card = listWrapper.findComponent(GeneratedImagesCard);
    expect(card.exists()).toBe(true);
    expect(card.text()).toContain('主力插画');
    expect(card.text()).toContain('16:9');
    expect(card.text()).toContain('2K');

    // 展开参数详情。
    await buttonByText(card.element, '参数详情')!.click();
    await flushPromises();
    expect(card.text()).toContain('青瓦古镇雨夜灯笼');
    expect(card.text()).toContain('模糊, 水印');
    expect(card.text()).toContain('参考线稿.png');

    // 归档前即可直接复制图片本体到剪贴板，不再存在 Markdown“复制插图”按钮。
    expect(buttonByText(card.element, '复制插图')).toBeUndefined();
    await buttonByText(card.element, '复制图片')!.click();
    await flushPromises();
    expect(copyImageSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(copyImageSpy.mock.calls[0]![0] as Uint8Array)).toEqual(Array.from(samplePng));

    // 打开“保存到资料树”弹窗并提交。
    await buttonByText(card.element, '保存到资料树')!.click();
    await flushPromises();
    const dialog = document.querySelector('[data-slot="app-dialog-content"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('保存到作品资料树');
    const nameInput = dialog.querySelector('input[placeholder*="character-portrait"]') as HTMLInputElement;
    nameInput.value = '雨夜古镇.png';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushPromises();

    const submitButton = buttonByText(dialog, '保存到资料树')!;
    submitButton.click();
    await flushPromises();
    expect(dialog.querySelector('[role="alert"]')?.textContent ?? '').toBe('');
    await vi.waitFor(() => expect(card.text()).toContain('已保存至资料树'));

    // 验证真实作品资料树与 SQLite 溯源记录均已落库。
    const savedEntry = useCreationStore().entries.find(entry => entry.title === '雨夜古镇.png');
    expect(savedEntry).toBeDefined();

    // 归档后依然保持复制图片能力（按钮在冷却期内可能显示“已复制”）。
    expect(buttonByText(card.element, '复制插图')).toBeUndefined();
    const copyButtonAfterArchive = buttonByText(card.element, '复制图片') ?? buttonByText(card.element, '已复制');
    expect(copyButtonAfterArchive).toBeDefined();
    copyButtonAfterArchive!.click();
    await flushPromises();
    expect(copyImageSpy).toHaveBeenCalledTimes(2);

    expect(resourceDirId).toBeTruthy();
    const meta = creation.executeAuthor({
      method: 'getImageGeneration',
      input: { workId, entryId: savedEntry!.id }
    });
    expect(meta.ok).toBe(true);
    if (meta.ok) {
      expect(meta.value).toMatchObject({
        entryId: savedEntry!.id,
        prompt: '青瓦古镇雨夜灯笼',
        negativePrompt: '模糊, 水印',
        model: 'gpt-image-1',
        aspectRatio: '16:9',
        size: '2K'
      });
    }
  });
});

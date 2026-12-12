import { createAssistantMessageEventStream, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';

import { EmbeddingConfiguration, HostModelConfiguration } from '@chaptale/agent-host';
import { HostApplication } from '@chaptale/agent-host/application';
import {
  attachmentSizeLimitHint,
  maxAttachmentBytes,
  maxMessageAttachments,
  type ChatEntryReference,
  type HostCommand,
  type HostCommands,
  type SessionView
} from '@chaptale/agent-host/protocol';
import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, Entry } from '@chaptale/creation/contracts';
import type { ChaptaleDesktopApi, SelectedAttachmentFile } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { useCreationStore } from '@/features/creation';
import { useEditorContext, useEditorStore } from '@/features/editor';
import { useWorkbenchStore } from '@/features/workbench';

import MessageComposer from '../components/MessageComposer.vue';
import {
  draftFromBrowserFile,
  isBitmapImageFile,
  toPlainAttachmentInput,
  useComposerAttachments,
  validateAttachmentAddition
} from '../session/attachments';
import {
  buildMentionCandidates,
  filterMentionCandidates,
  matchDraftMention,
  removeMentionToken,
  toPlainEntryReferences
} from '../session/references';
import { useAgentStore } from '../store';
import { mountMessageList } from './mount-message-list';

const PNG_1X1 = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 15, 4, 0, 9, 251, 3, 253, 167, 202, 232, 130, 0, 0, 0, 0, 73, 69, 78,
  68, 174, 66, 96, 130
]);

function unwrap<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe('@ 引用与附件工具函数契约', () => {
  it('精确识别 @ 提及边界并排除邮箱，支持移除片段与定位新光标', () => {
    expect(matchDraftMention('@', 1)).toEqual({ query: '', start: 0, end: 1 });
    expect(matchDraftMention('请参考 @第三回', 8)).toEqual({ query: '第三回', start: 4, end: 8 });
    expect(matchDraftMention('（@人物）', 4)).toEqual({ query: '人物', start: 1, end: 4 });
    expect(matchDraftMention('联系 user@example.com', 19)).toBeNull();
    expect(matchDraftMention('@第三回 润色', 7)).toBeNull();

    const match = matchDraftMention('参考 @第三回 改一下', 7)!;
    expect(removeMentionToken('参考 @第三回 改一下', match)).toEqual({ text: '参考  改一下', caret: 3 });
  });

  it('按文稿优先与目录树深度优先构建候选，并按前缀 > 包含 > 路径排序筛选', () => {
    const sampleTime = Date.UTC(2026, 0, 1);
    const entries: Entry[] = [
      {
        id: 'res-img',
        section: 'resource',
        parentId: 'res-dir',
        kind: 'file',
        title: '长安城图',
        format: null,
        fileName: 'map.png',
        wordCount: 0,
        charCount: 0,
        revisionId: 'r-img',
        position: 0,
        createdAt: sampleTime,
        updatedAt: sampleTime
      },
      {
        id: 'res-dir',
        section: 'resource',
        parentId: null,
        kind: 'directory',
        title: '舆图集',
        format: null,
        fileName: null,
        wordCount: 0,
        charCount: 0,
        revisionId: 'r-dir',
        position: 0,
        createdAt: sampleTime,
        updatedAt: sampleTime
      },
      {
        id: 'doc-2',
        section: 'manuscript',
        parentId: 'vol-1',
        kind: 'document',
        title: '第二回 长安雪',
        position: 1,
        format: 'markdown',
        fileName: null,
        wordCount: 100,
        charCount: 100,
        revisionId: 'r2',
        createdAt: sampleTime,
        updatedAt: sampleTime
      },
      {
        id: 'vol-1',
        section: 'manuscript',
        parentId: null,
        kind: 'directory',
        title: '第一卷',
        format: null,
        fileName: null,
        wordCount: 0,
        charCount: 0,
        revisionId: 'r-vol',
        position: 0,
        createdAt: sampleTime,
        updatedAt: sampleTime
      },
      {
        id: 'doc-1',
        section: 'manuscript',
        parentId: 'vol-1',
        kind: 'document',
        title: '第一回',
        position: 0,
        format: 'markdown',
        fileName: null,
        wordCount: 100,
        charCount: 100,
        revisionId: 'r1',
        createdAt: sampleTime,
        updatedAt: sampleTime
      }
    ];
    const candidates = buildMentionCandidates('w', entries);
    expect(candidates.map(item => item.reference.entryId)).toEqual(['vol-1', 'doc-1', 'doc-2', 'res-dir', 'res-img']);
    expect(candidates[4]!.parentPath).toBe('舆图集');
    expect(candidates[4]!.isImage).toBe(true);

    const filtered = filterMentionCandidates(candidates, '长安');
    expect(filtered.map(item => item.reference.entryId)).toEqual(['res-img', 'doc-2']);
  });

  it('区分位图与 SVG、校验体积与数量上限，并剥离 Vue 代理且释放全部 ObjectURL', async () => {
    expect(isBitmapImageFile('sketch.png', 'image/png')).toBe(true);
    expect(isBitmapImageFile('diagram.svg', 'image/svg+xml')).toBe(false);
    expect(isBitmapImageFile('notes.md', 'text/markdown')).toBe(false);

    const overSize = validateAttachmentAddition(0, [{ name: 'movie.mp4', size: maxAttachmentBytes + 1 }]);
    expect(overSize).toContain('movie.mp4');
    expect(overSize).toContain(attachmentSizeLimitHint);
    expect(validateAttachmentAddition(maxMessageAttachments, [{ name: 'a.txt', size: 10 }])).toContain(
      `最多附带 ${maxMessageAttachments} 个附件`
    );

    // 剥离 Vue reactive 代理，确保能安全通过 structuredClone（模拟 Electron IPC）。
    const proxiedRef = reactive<ChatEntryReference>({
      workId: 'w',
      entryId: 'd1',
      title: '序章',
      section: 'manuscript',
      kind: 'document'
    });
    expect(() => structuredClone(toPlainEntryReferences([proxiedRef]))).not.toThrow();
    const proxiedBytes = reactive({
      source: 'bytes' as const,
      name: 'a.png',
      mimeType: 'image/png',
      data: new Uint8Array([1, 2, 3])
    });
    const plain = toPlainAttachmentInput(proxiedBytes);
    expect(() => structuredClone(plain)).not.toThrow();

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
      revokedUrls.push(url);
    });
    try {
      const key = ref('draft-1');
      const store = useComposerAttachments(key);
      const imgFile = new File([PNG_1X1], 'image.png', { type: 'image/png' });
      const built = await draftFromBrowserFile(imgFile, undefined, '粘贴图片');
      expect(built.name).toBe('粘贴图片.png');
      expect(built.kind).toBe('image');
      expect(built.ownsPreviewUrl).toBe(true);

      expect(store.add([built]).ok).toBe(true);
      store.remove(built.localId);
      expect(revokedUrls).toEqual(['blob:test-1']);

      // 超数量添加时必须即时释放刚创建的 ObjectURL，避免泄漏。
      const batch = [];
      for (let i = 0; i < maxMessageAttachments + 1; i++) {
        batch.push(await draftFromBrowserFile(new File([PNG_1X1], `p-${i}.png`, { type: 'image/png' })));
      }
      const rejected = store.add(batch);
      expect(rejected.ok).toBe(false);
      expect(revokedUrls).toHaveLength(1 + maxMessageAttachments + 1);
      store.dispose();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});

describe('桌面界面 @ 引用、附件发送、编辑重发与打开芯片集成', () => {
  let wrapper: VueWrapper | undefined;
  let pinia: Pinia | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    if (pinia) {
      disposePinia(pinia);
      pinia = undefined;
    }
    Reflect.deleteProperty(window, 'chaptaleDesktop');
    localStorage.clear();
  });

  async function setupRealEnvironment() {
    const root = await mkdtemp(join(tmpdir(), 'chaptale-ui-attachments-'));
    for (const part of ['agent', 'sessions', 'work', 'data', 'sample']) await mkdir(join(root, part));
    const sampleImgPath = join(root, 'sample', 'scene.png');
    const sampleDocPath = join(root, 'sample', 'outline.txt');
    await writeFile(sampleImgPath, PNG_1X1);
    await writeFile(sampleDocPath, '人物设定与提纲', 'utf8');

    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false
    });
    const textModel = { provider: 'attach-test', id: 'text-only' };
    const visionModel = { provider: 'attach-test', id: 'vision-pro' };
    let holdNextTurn = false;
    let releaseTurn: (() => void) | undefined;
    let turnStarted: (() => void) | undefined;

    runtime.registerProvider('attach-test', {
      baseUrl: 'http://127.0.0.1:9',
      api: 'attach-test',
      apiKey: 'offline-test',
      models: [
        {
          id: textModel.id,
          name: '纯文本模型',
          reasoning: false,
          input: ['text'],
          contextWindow: 8192,
          maxTokens: 512,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        },
        {
          id: visionModel.id,
          name: '读图模型',
          reasoning: false,
          input: ['text', 'image'],
          contextWindow: 8192,
          maxTokens: 512,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ],
      streamSimple: (target, _context, request) => {
        const stream = createAssistantMessageEventStream();
        const offlineStop = {
          role: 'assistant' as const,
          content: [],
          api: target.api,
          provider: target.provider,
          model: target.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          },
          stopReason: 'error' as const,
          errorMessage: '离线测试捕获结束',
          timestamp: Date.now()
        };
        if (holdNextTurn) {
          holdNextTurn = false;
          request?.signal?.addEventListener(
            'abort',
            () => {
              stream.push({
                type: 'error',
                reason: 'aborted',
                error: { ...offlineStop, stopReason: 'aborted', errorMessage: '已取消' }
              });
            },
            { once: true }
          );
          releaseTurn = () => {
            stream.push({ type: 'error', reason: 'error', error: offlineStop });
          };
          turnStarted?.();
        } else {
          queueMicrotask(() => {
            stream.push({ type: 'error', reason: 'error', error: offlineStop });
          });
        }
        return stream;
      }
    });

    const author = new CreationApplication(await openCreationStorage({ rootDir: join(root, 'creation') }));
    const work = unwrap(
      author.executeAuthor({
        method: 'createWork',
        input: { commandId: crypto.randomUUID(), title: '云梦录', kind: 'novel' }
      })
    );
    const vol = unwrap(
      author.executeAuthor({
        method: 'createEntry',
        input: {
          commandId: crypto.randomUUID(),
          workId: work.id,
          section: 'manuscript',
          parentId: null,
          kind: 'directory',
          title: '第一卷'
        }
      })
    );
    const chapter = unwrap(
      author.executeAuthor({
        method: 'createEntry',
        input: {
          commandId: crypto.randomUUID(),
          workId: work.id,
          section: 'manuscript',
          parentId: vol.id,
          kind: 'document',
          title: '第一回 烟雨渡',
          format: 'markdown',
          content: '江上起雾。'
        }
      })
    );
    const host = await HostApplication.create({
      cwd: join(root, 'work'),
      agentDir: join(root, 'agent'),
      sessionDir: join(root, 'sessions'),
      settingsFile: join(root, 'data', 'settings.json'),
      builtinInstructions: [{ name: '默认', role: 'system', text: '离线测试指令', enabled: true }],
      modelRuntime: runtime,
      modelConfiguration: new HostModelConfiguration(join(root, 'config'), runtime),
      embeddingConfiguration: new EmbeddingConfiguration(join(root, 'config')),
      creation: author,
      tools: () => []
    });

    let nextPicked: SelectedAttachmentFile[] | null = null;
    const openedAttachments: { id: string; attachmentId: string }[] = [];
    const readAttachments: { id: string; attachmentId: string }[] = [];

    const agentClient: ChaptaleDesktopApi['agentHost'] = {
      request: <K extends keyof HostCommands>(method: K, input: HostCommands[K]['input']) =>
        host.execute({ method, input: structuredClone(input) } as HostCommand) as Promise<HostCommands[K]['output']>,
      subscribe: listener => host.subscribe(listener),
      onDisconnected: () => () => {},
      selectAttachments: async () => nextPicked,
      readAttachment: async target => {
        readAttachments.push(target);
        const located = await agentClient.request('locateAttachment', target);
        return readFile(located.path);
      },
      openAttachment: async target => {
        openedAttachments.push(target);
      }
    };
    const creationClient = {
      request: (method: string, input: unknown) => author.execute({ method, input: structuredClone(input) } as never),
      subscribe: (listener: (event: unknown) => void) => author.subscribe(listener as never),
      onDisconnected: () => () => {}
    };
    Object.defineProperty(window, 'chaptaleDesktop', {
      configurable: true,
      value: { agentHost: agentClient, creation: creationClient }
    });

    pinia = createPinia();
    setActivePinia(pinia);
    const creation = useCreationStore();
    await creation.connect();
    await creation.openWork(work.id);
    const agent = useAgentStore();
    agent.setEditorContextSource(useEditorContext());
    await agent.connect();

    return {
      root,
      author,
      host,
      work,
      vol,
      chapter,
      textModel,
      visionModel,
      sampleImgPath,
      sampleDocPath,
      agent,
      creation,
      openedAttachments,
      readAttachments,
      setPicked: (files: SelectedAttachmentFile[] | null) => {
        nextPicked = files;
      },
      holdTurn: () => {
        holdNextTurn = true;
        return new Promise<void>(resolve => {
          turnStarted = resolve;
        });
      },
      waitSettled: () =>
        new Promise<void>(resolve => {
          const off = host.subscribe(event => {
            if (event.kind === 'running' && !event.running) {
              off();
              resolve();
            }
          });
        }),
      finishTurn: () => releaseTurn?.(),
      dispose: async () => {
        await host.dispose();
        author.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  }

  it('甲确认保存后切到乙，消息与附件只发给甲，两个会话后续输入互不影响', async () => {
    const env = await setupRealEnvironment();
    try {
      const { agent, visionModel, chapter, sampleDocPath, host } = env;
      agent.selectedModel = visionModel;
      const a = (await agent.create())!;
      await agent.newDraft();
      agent.selectedModel = visionModel;
      const b = (await agent.create())!;
      expect(agent.error).toBe('');
      agent.draft = '乙的草稿';
      await agent.select(a);
      agent.draft = '甲的第一条';
      env.setPicked([{ path: sampleDocPath, name: 'outline.txt', size: 21 }]);
      await agent.pickAttachments();
      const gate = Promise.withResolvers<void>();
      const context = useEditorContext();
      agent.setEditorContextSource({
        async prepare(...args) {
          const prepared = await context.prepare(...args);
          await gate.promise;
          return prepared;
        }
      });
      agent.addReference({
        workId: env.work.id,
        entryId: chapter.id,
        kind: 'document',
        section: chapter.section,
        title: chapter.title
      });
      const settled = env.waitSettled();
      const sending = agent.send();
      agent.draft = '甲的第二条';
      await agent.select(b);
      gate.resolve();
      await sending;
      expect(agent.activeId).toBe(b);
      expect(agent.draft).toBe('乙的草稿');
      await settled;
      const first = host.snapshot().sessions.find(item => item.id === a)!;
      expect(first.messages.find(item => item.role === 'user')).toMatchObject({
        text: '甲的第一条',
        references: [{ entryId: chapter.id }],
        attachments: [{ name: 'outline.txt' }]
      });
      expect(agent.active!.messages.some(item => item.role === 'user')).toBe(false);
      await agent.select(a);
      expect(agent.draft).toBe('甲的第二条');
      expect(agent.draftAttachments).toHaveLength(0);
      expect(agent.draftReferences).toHaveLength(0);
    } finally {
      await env.dispose();
    }
  });

  it('粘贴图片后立刻发送，新会话准备中可继续输入，连续回车只发出一条带图消息', async () => {
    const env = await setupRealEnvironment();
    const gate = Promise.withResolvers<ArrayBuffer>();
    try {
      const { agent, visionModel } = env;
      agent.selectedModel = visionModel;
      wrapper = mount(MessageComposer, { attachTo: document.body, global: { plugins: [pinia!] } });
      const image = new File([PNG_1X1], '截图.png', { type: 'image/png' });
      vi.spyOn(image, 'arrayBuffer').mockReturnValue(gate.promise);
      const settled = env.waitSettled();
      const reading = agent.addBrowserFiles([image]);
      agent.draft = '看看这张图';
      const sending = agent.send();
      await flushPromises();
      expect(wrapper.find('button[aria-label="正在准备发送"] .animate-spin').exists()).toBe(true);
      expect(agent.draft).toBe('');
      await wrapper.get('textarea').setValue('下一条');
      await wrapper.get('textarea').trigger('keydown', { key: 'Enter' });
      gate.resolve(PNG_1X1.slice().buffer);
      await Promise.all([reading, sending, settled]);
      await flushPromises();
      expect(agent.error).toBe('');
      expect(agent.active!.messages.filter(item => item.role === 'user')).toMatchObject([
        { text: '看看这张图', attachments: [{ name: '截图.png' }] }
      ]);
      expect(agent.draft).toBe('下一条');
      expect(agent.draftAttachments).toHaveLength(0);
      expect(wrapper.find('[aria-label="正在准备发送"]').exists()).toBe(false);
    } finally {
      gate.resolve(PNG_1X1.slice().buffer);
      await env.dispose();
    }
  });

  it('图片读取失败时保留后写的消息，第一条仍可带原图重试', async () => {
    const env = await setupRealEnvironment();
    try {
      const { agent, visionModel, chapter } = env;
      agent.selectedModel = visionModel;
      const editor = useEditorStore();
      await editor.openDocument(chapter.id);
      const buffer = editor.getBuffer(chapter.id)!;
      buffer.update(buffer.state.update({ selection: { anchor: 0, head: 2 } }).state);
      wrapper = mount(MessageComposer, { attachTo: document.body, global: { plugins: [pinia!] } });
      const image = new File([PNG_1X1], '截图.png', { type: 'image/png' });
      vi.spyOn(image, 'arrayBuffer').mockRejectedValueOnce(new Error('图片读取失败'));
      const reading = agent.addBrowserFiles([image]);
      agent.draft = '第一条';
      const sending = agent.send();
      agent.draft = '正在写第二条';
      await Promise.all([reading, sending]);
      await flushPromises();
      expect(agent.draft).toBe('正在写第二条');
      expect(agent.active).toBeUndefined();
      expect(wrapper.text()).toContain('第一条');
      expect(wrapper.text()).toContain('图片读取失败');
      const retry = wrapper.findAll('button').find(button => button.text() === '重试')!;
      agent.selectedModel = env.textModel;
      await retry.trigger('click');
      expect(agent.error).toContain('当前模型不支持图片');
      expect(agent.draft).toBe('正在写第二条');
      agent.selectedModel = visionModel;
      buffer.update(buffer.state.update({ selection: { anchor: 2, head: 4 } }).state);
      const settled = env.waitSettled();
      await retry.trigger('click');
      await settled;
      expect(agent.active?.messages.find(item => item.role === 'user')).toMatchObject({
        text: '第一条',
        editorContext: { entryId: chapter.id, selection: '江上' },
        attachments: [{ name: '截图.png' }]
      });
      expect(agent.draft).toBe('正在写第二条');
    } finally {
      await env.dispose();
    }
  });

  it('取消发送前的文稿保存后，完整恢复新会话的草稿、选区、引用和附件', async () => {
    const env = await setupRealEnvironment();
    try {
      const { agent, work, chapter, visionModel, sampleDocPath } = env;
      const editor = useEditorStore();
      await editor.openDocument(chapter.id);
      const buffer = editor.getBuffer(chapter.id)!;
      buffer.replaceContent('待保存');
      editor.updateBuffer(chapter.id, buffer);
      agent.selectedModel = visionModel;
      agent.draft = '  保留换行\n';
      const reference = { workId: work.id, entryId: chapter.id, title: chapter.title, section: chapter.section };
      agent.quoteToChat({ ...reference, selection: '待保存' });
      agent.addReference({ ...reference, kind: 'document' });
      env.setPicked([{ path: sampleDocPath, name: 'outline.txt', size: 21 }]);
      await agent.pickAttachments();
      const sending = agent.send();
      await flushPromises();
      expect(editor.unsavedPrompt?.titles).toEqual([chapter.title]);
      editor.resolveUnsaved('cancel');
      await sending;
      expect(agent.draft).toBe('  保留换行\n');
      expect(agent.quotedSelection?.selection).toBe('待保存');
      expect(agent.draftReferences).toMatchObject([{ entryId: chapter.id }]);
      expect(agent.draftAttachments).toMatchObject([{ name: 'outline.txt' }]);
      expect(agent.active).toBeUndefined();
    } finally {
      await env.dispose();
    }
  });

  it('支持 @ 选条目、附件挑选/粘贴/拖放、纯文本模型拦截图片、仅附件发送，以及排队撤回与原地编辑保留附件', async () => {
    const env = await setupRealEnvironment();
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${Math.random()}`);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      const { agent, chapter, textModel, visionModel, sampleImgPath, sampleDocPath } = env;
      agent.selectedModel = textModel;
      wrapper = mount(MessageComposer, { attachTo: document.body, global: { plugins: [pinia!] } });

      // 1. 输入 @ 触发作品条目搜索，键盘回车选中后转为芯片并清除草稿中的 @query。
      const textarea = wrapper.get('textarea');
      await textarea.setValue('@烟雨');
      await flushPromises();
      const listbox = wrapper.get('[role="listbox"][aria-label="引用作品条目"]');
      expect(listbox.text()).toContain('第一回 烟雨渡');
      expect(listbox.text()).toContain('文稿 · 第一卷');
      await textarea.trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(agent.draft).toBe('');
      expect(agent.draftReferences).toHaveLength(1);
      expect(agent.draftReferences[0]!.entryId).toBe(chapter.id);
      expect(wrapper.text()).toContain('第一回 烟雨渡');

      // 2. 粘贴与拖放事件可加入浏览器 File；超 25 MB 文件触发清晰提示（含大文件让 Agent 用工具读取）。
      const pastedFile = new File([PNG_1X1], 'image.png', { type: 'image/png' });
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { files: [pastedFile], items: [] }
      });
      wrapper.get('.agent-composer-box').element.dispatchEvent(pasteEvent);
      await flushPromises();
      expect(pasteEvent.defaultPrevented).toBe(true);
      expect(agent.draftAttachments.map(item => item.name)).toEqual(['粘贴图片.png']);
      await wrapper.get('button[aria-label="移除附件 粘贴图片.png"]').trigger('click');
      await flushPromises();
      expect(agent.draftAttachments).toHaveLength(0);

      const bigFile = new File(['x'], 'huge.zip', { type: 'application/zip' });
      Object.defineProperty(bigFile, 'size', { value: maxAttachmentBytes + 1 });
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { types: ['Files'], files: [bigFile], items: [] }
      });
      wrapper.get('.agent-composer-box').element.dispatchEvent(dropEvent);
      await flushPromises();
      expect(agent.error).toContain('huge.zip');
      expect(agent.error).toContain(attachmentSizeLimitHint);
      expect(agent.draftAttachments).toHaveLength(0);

      // 3. 通过系统选择器添加图片与文档附件；当前模型不支持图片时提前提示并拦截发送。
      env.setPicked([
        {
          path: sampleImgPath,
          name: 'scene.png',
          size: PNG_1X1.byteLength,
          previewDataUrl: 'data:image/png;base64,AA=='
        },
        { path: sampleDocPath, name: 'outline.txt', size: 21 }
      ]);
      await wrapper.get('button[aria-label="添加附件"]').trigger('click');
      await flushPromises();
      expect(agent.draftAttachments).toHaveLength(2);
      expect(agent.imageAttachmentBlocked).toBe(true);
      expect(wrapper.get('.agent-composer-image-warning').text()).toContain('当前模型不支持图片');
      expect(wrapper.get('button[aria-label="发送"]').attributes('disabled')).toBeDefined();

      // 4. 切到读图模型后，不输入文字也可直接发送（仅附件 + @ 引用）。
      agent.selectedModel = visionModel;
      await flushPromises();
      expect(agent.imageAttachmentBlocked).toBe(false);
      expect(wrapper.get('button[aria-label="发送"]').attributes('disabled')).toBeUndefined();

      const settled = env.waitSettled();
      await agent.send();
      await settled;
      await flushPromises();

      expect(agent.active).toBeDefined();
      const sentUser = agent.active!.messages.find(item => item.role === 'user')!;
      expect(sentUser.text).toBe('');
      expect(sentUser.references?.map(item => item.entryId)).toEqual([chapter.id]);
      expect(sentUser.attachments?.map(item => item.name)).toEqual(['scene.png', 'outline.txt']);

      // 5. MessageList 展示引用芯片、图片缩略图与文件芯片，且无空正文气泡；点击图片进灯箱，点击文件调 openAttachment。
      const list = mountMessageList({
        props: {
          session: agent.active!,
          approvals: [],
          outgoing: [],
          supportsImages: true
        },
        global: { plugins: [pinia!] }
      });
      await flushPromises();
      expect(list.find('.agent-user-text').exists()).toBe(false);
      expect(list.text()).toContain('第一回 烟雨渡');
      expect(list.text()).toContain('scene.png');
      expect(list.text()).toContain('outline.txt');
      expect(env.readAttachments.some(call => call.attachmentId === sentUser.attachments![0]!.id)).toBe(true);

      await list.get('button[aria-label="预览图片 scene.png"]').trigger('click');
      await flushPromises();
      expect(document.body.querySelector('[data-slot="app-image-lightbox"]')).not.toBeNull();
      document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭预览"]')?.click();
      await flushPromises();

      await list.get('button[aria-label="打开附件 outline.txt"]').trigger('click');
      await flushPromises();
      expect(env.openedAttachments).toEqual([{ id: agent.active!.id, attachmentId: sentUser.attachments![1]!.id }]);

      // 原地重试保留原引用与全部附件。
      await list.get('.agent-user button[aria-label="重试消息"]').trigger('click');
      const retryEmitted = list.emitted('editMessage')?.[0]?.[0] as {
        entryId: string;
        text: string;
        references?: ChatEntryReference[];
        attachments?: { source: string; attachmentId?: string }[];
      };
      expect(retryEmitted.references?.map(item => item.entryId)).toEqual([chapter.id]);
      expect(retryEmitted.attachments).toEqual([
        { source: 'existing', attachmentId: sentUser.attachments![0]!.id },
        { source: 'existing', attachmentId: sentUser.attachments![1]!.id }
      ]);

      // 原地编辑保留原引用与附件，支持移除引用并重发。
      await list.get('.agent-user button[aria-label="编辑消息"]').trigger('click');
      await flushPromises();
      expect(list.find('.agent-user-edit').text()).toContain('第一回 烟雨渡');
      expect(list.find('.agent-user-edit').text()).toContain('scene.png');
      await list.get('.agent-user-edit button[aria-label="移除引用 第一回 烟雨渡"]').trigger('click');
      await list.get('textarea[aria-label="编辑消息"]').setValue('只留附件重新看');
      await list
        .findAll('.agent-user-edit-actions button')
        .find(button => button.text() === '发送')!
        .trigger('click');
      const editEmitted = list.emitted('editMessage')?.[1]?.[0] as {
        entryId: string;
        text: string;
        references?: ChatEntryReference[];
        attachments?: { source: string; attachmentId?: string }[];
      };
      expect(editEmitted.text).toBe('只留附件重新看');
      expect(editEmitted.references).toBeUndefined();
      expect(editEmitted.attachments).toEqual([
        { source: 'existing', attachmentId: sentUser.attachments![0]!.id },
        { source: 'existing', attachmentId: sentUser.attachments![1]!.id }
      ]);
      list.unmount();

      // 6. 运行中排队发送（含拖入文件与引用）并撤回重改：完整恢复引用与附件。
      const started = env.holdTurn();
      agent.draft = '开始本轮';
      await agent.send();
      await started;
      await flushPromises();

      agent.addReference({
        workId: env.work.id,
        entryId: chapter.id,
        title: chapter.title,
        section: 'manuscript',
        kind: 'document'
      });
      await agent.addBrowserFiles([new File([PNG_1X1], 'paste.png', { type: 'image/png' })], '粘贴图片');
      agent.draft = '排队补充';
      await agent.send('followUp');
      await flushPromises();
      expect(agent.active!.queued).toHaveLength(1);
      expect(agent.active!.queued![0]!.references?.map(item => item.entryId)).toEqual([chapter.id]);
      expect(agent.active!.queued![0]!.attachments).toHaveLength(1);

      await agent.recallQueued('followUp', 0);
      await flushPromises();
      expect(agent.draft).toBe('排队补充');
      expect(agent.draftReferences.map(item => item.entryId)).toEqual([chapter.id]);
      expect(agent.draftAttachments).toHaveLength(1);
      expect(agent.draftAttachments[0]!.input.source).toBe('existing');

      const settleHeld = env.waitSettled();
      env.finishTurn();
      await settleHeld;
      await flushPromises();

      // 7. 切换到独立会话时隐藏 @ 引用入口，避免跨作品误引用。
      await agent.newDraft(true);
      await flushPromises();
      expect(wrapper.find('button[aria-label="引用作品条目"]').exists()).toBe(false);
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      await env.dispose();
    }
  });

  it('点击已发送消息的引用芯片按类型打开文档或展开目录，已删除条目退化为不可点击静态芯片', async () => {
    const env = await setupRealEnvironment();
    try {
      const { agent, creation, work, vol, chapter } = env;
      const editor = useEditorStore();
      const navigation = useWorkbenchStore();
      navigation.sidebarOpen = false;
      navigation.sidebarView = 'search';

      // 注入与 WorkbenchLayout 一致的打开器，验证点击行为与不可打开时的降级展示。
      agent.setEntryOpener({
        canOpen: refItem => creation.workId === refItem.workId && creation.entries.some(e => e.id === refItem.entryId),
        open: async refItem => {
          const entry = creation.entries.find(e => e.id === refItem.entryId);
          if (!entry) return;
          if (entry.kind === 'document') {
            await editor.openDocument(entry.id);
            return;
          }
          if (entry.kind === 'directory') {
            const view = creation.view!;
            view.section = entry.section;
            view[entry.section].expandedIds = [...new Set([...view[entry.section].expandedIds, entry.id])];
            view[entry.section].selectedId = entry.id;
            navigation.sidebarView = 'explorer';
            navigation.sidebarOpen = true;
          }
        }
      });

      const viewSession: SessionView = {
        id: 'session-open',
        sessionId: 'session-open',
        file: 'history.jsonl',
        workId: work.id,
        running: false,
        compacting: false,
        instructions: [],
        mode: 'review',
        messages: [
          {
            entryId: 'u-open',
            role: 'user',
            text: '看看这几项',
            thinking: '',
            tools: [],
            references: [
              { workId: work.id, entryId: chapter.id, title: chapter.title, section: 'manuscript', kind: 'document' },
              { workId: work.id, entryId: vol.id, title: vol.title, section: 'manuscript', kind: 'directory' },
              { workId: work.id, entryId: 'deleted-id', title: '已删草稿', section: 'manuscript', kind: 'document' }
            ]
          }
        ]
      };

      const list = mountMessageList({
        props: { session: viewSession, approvals: [], outgoing: [] },
        global: { plugins: [pinia!] }
      });
      await flushPromises();

      // 存在的文档与目录渲染为可点击按钮；已删除条目渲染为非按钮静态芯片。
      await list.get(`button[aria-label="打开引用 ${chapter.title}"]`).trigger('click');
      await flushPromises();
      expect(editor.activeId).toBe(chapter.id);

      await list.get(`button[aria-label="打开引用 ${vol.title}"]`).trigger('click');
      await flushPromises();
      expect(navigation.sidebarView).toBe('explorer');
      expect(navigation.sidebarOpen).toBe(true);
      expect(creation.view!.manuscript.expandedIds).toContain(vol.id);
      expect(creation.view!.manuscript.selectedId).toBe(vol.id);

      expect(list.find('button[aria-label="打开引用 已删草稿"]').exists()).toBe(false);
      expect(list.text()).toContain('已删草稿');
      list.unmount();
    } finally {
      await env.dispose();
    }
  });
});

import { flushPromises, mount } from '@vue/test-utils';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { Entry, ImageGenerationMetadata } from '@chaptale/creation/contracts';
import { openCreationStorage } from '@chaptale/storage';

import FilePreview from '../files/FilePreview.vue';
import { setFilePreviewHandlers } from '../files/preview-bridge';

const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let root: string;
let creation: CreationApplication;
let workId: string;
let plainEntry: Entry;
let generatedEntry: Entry;
let wrapper: ReturnType<typeof mount> | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-file-preview-'));
  creation = new CreationApplication(await openCreationStorage({ rootDir: join(root, 'creation') }));

  const work = creation.executeAuthor({
    method: 'createWork',
    input: { commandId: randomUUID(), title: '云梦记', kind: 'novel' }
  });
  if (!work.ok) throw new Error(work.error.message);
  workId = work.value.id;

  const plainPath = join(root, 'manual-photo.png');
  const genPath = join(root, 'ai-castle.png');
  await writeFile(plainPath, samplePng);
  await writeFile(genPath, samplePng);

  const plainRes = await creation.execute({
    method: 'addFiles',
    input: {
      commandId: randomUUID(),
      workId,
      parentId: null,
      paths: [plainPath]
    }
  });
  if (!plainRes.ok) throw new Error(plainRes.error.message);
  plainEntry = plainRes.value.entries[0]!;

  const genRes = await creation.addGeneratedImageFile({
    commandId: randomUUID(),
    workId,
    parentId: null,
    sourcePath: genPath,
    fileName: 'ai-castle.png',
    title: '月下古城.png',
    imageGeneration: {
      prompt: '满月下的雪原石堡，暖黄色窗火',
      negativePrompt: '模糊, 现代建筑',
      provider: 'sd-webui',
      model: 'castle-xl.safetensors',
      aspectRatio: '16:9',
      size: '2K',
      params: {
        profileId: 'sd-xl',
        profileName: '本地 XL',
        seed: 9527,
        steps: 28,
        cfgScale: 7.5,
        samplerName: 'DPM++ 2M',
        denoisingStrength: 0.65
      },
      references: [{ kind: 'entry', label: '草图.png', entryId: plainEntry.id }],
      source: 'agent',
      sourceSessionId: 'sess-castle-1',
      usage: null,
      createdAt: Date.UTC(2026, 5, 1, 12, 30)
    }
  });
  if (!genRes.ok) throw new Error(genRes.error.message);
  generatedEntry = genRes.value;

  Object.defineProperty(window, 'chaptaleDesktop', {
    configurable: true,
    value: {
      creation: {
        request: (method: string, input: unknown) => creation.execute({ method, input } as never),
        readFile: async ({
          workId: targetWorkId,
          entryId,
          trashed
        }: {
          workId: string;
          entryId: string;
          trashed?: boolean;
        }) => {
          const located = await creation.execute({
            method: 'locateFile',
            input: { workId: targetWorkId, entryId, trashed: Boolean(trashed) }
          });
          if (!located.ok) throw new Error(located.error.message);
          return new Uint8Array(await readFile(located.value.path));
        }
      }
    }
  });
});

afterEach(async () => {
  setFilePreviewHandlers(undefined);
  wrapper?.unmount();
  wrapper = undefined;
  document.body.innerHTML = '';
  delete (window as { chaptaleDesktop?: unknown }).chaptaleDesktop;
  creation.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const buttonByText = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll('button')].find(item => item.textContent?.trim() === label);

describe('资料树图片预览生成溯源', () => {
  it('普通导入图片不显示生成信息按钮', async () => {
    wrapper = mount(FilePreview, {
      props: {
        workId,
        entry: plainEntry
      },
      attachTo: document.body
    });
    await flushPromises();

    expect(document.body.querySelector('button[aria-label="查看生成信息"]')).toBeNull();
  });

  it('归档生成图支持展开查看溯源元数据、复制提示词、触发再生成与跳转来源会话', async () => {
    const onRegenerate = vi.fn<(meta: ImageGenerationMetadata) => void>();
    const onOpenSession = vi.fn<(sessionId: string) => void>();
    setFilePreviewHandlers({ onRegenerate, onOpenSession });

    const onUpdateEntry = vi.fn();
    wrapper = mount(FilePreview, {
      props: {
        workId,
        entry: generatedEntry,
        'onUpdate:entry': onUpdateEntry
      },
      attachTo: document.body
    });

    await vi.waitFor(() => {
      expect(document.body.querySelector('button[aria-label="查看生成信息"]')).not.toBeNull();
    });

    const toggle = document.body.querySelector('button[aria-label="查看生成信息"]') as HTMLButtonElement;
    toggle.click();
    await flushPromises();

    const aside = document.body.querySelector('aside[aria-label="生成信息"]')!;
    expect(aside).not.toBeNull();
    expect(aside.textContent).toContain('Agent 生成');
    expect(aside.textContent).toContain('满月下的雪原石堡，暖黄色窗火');
    expect(aside.textContent).toContain('模糊, 现代建筑');
    expect(aside.textContent).toContain('本地 XL');
    expect(aside.textContent).toContain('SD WebUI');
    expect(aside.textContent).toContain('castle-xl.safetensors');
    expect(aside.textContent).toContain('16:9 · 2K');
    expect(aside.textContent).toContain('Seed 9527');
    expect(aside.textContent).toContain('Steps 28');
    expect(aside.textContent).toContain('CFG 7.5');
    expect(aside.textContent).toContain('草图.png');

    // 复制提示词。
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    buttonByText(aside, '复制提示词')!.click();
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('满月下的雪原石堡，暖黄色窗火');

    // 点击“以此参数再生成”应关闭灯箱并通过桥接传递完整溯源。
    buttonByText(aside, '以此参数再生成')!.click();
    await flushPromises();
    expect(onUpdateEntry).toHaveBeenCalledWith(null);
    expect(onRegenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: generatedEntry.id,
        prompt: '满月下的雪原石堡，暖黄色窗火',
        sourceSessionId: 'sess-castle-1'
      })
    );

    // 模拟真实父组件响应 v-model:entry 更新为 null 后再次打开同一条目。
    await wrapper.setProps({ entry: null });
    await flushPromises();
    await wrapper.setProps({ entry: generatedEntry });
    await vi.waitFor(() => {
      expect(document.body.querySelector('button[aria-label="查看生成信息"]')).not.toBeNull();
    });
    (document.body.querySelector('button[aria-label="查看生成信息"]') as HTMLButtonElement).click();
    await flushPromises();
    const asideAgain = document.body.querySelector('aside[aria-label="生成信息"]')!;
    buttonByText(asideAgain, '查看来源会话')!.click();
    await flushPromises();
    expect(onOpenSession).toHaveBeenCalledWith('sess-castle-1');
  });
});

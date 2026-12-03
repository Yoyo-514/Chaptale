import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, Document, TextSearchResult } from '@chaptale/creation/contracts';
import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { useCreationStore } from '@/features/creation';
import { useEditorStore } from '@/features/editor';
import { useWorkbenchStore } from '@/features/workbench';

import WorkSearchPanel from '../WorkSearchPanel.vue';

function value<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

let root: string;
let author: CreationApplication;
let pinia: Pinia;
let creation: ReturnType<typeof useCreationStore>;
let editor: ReturnType<typeof useEditorStore>;
let workbench: ReturnType<typeof useWorkbenchStore>;
let workId: string;
let chapterA: string;
let chapterB: string;
let wrapper: VueWrapper | undefined;

function readDoc(documentId: string): Document {
  return value(author.executeAuthor({ method: 'readDocument', input: { workId, documentId } }));
}

function findDialogButton(label: string): HTMLButtonElement {
  const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')];
  const button = buttons.find(item => item.textContent?.trim() === label);
  if (!button) throw new Error(`未找到弹窗按钮：${label}`);
  return button;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-work-search-'));
  author = new CreationApplication(await openCreationStorage({ rootDir: root }));

  workId = value(
    author.executeAuthor({
      method: 'createWork',
      input: { commandId: crypto.randomUUID(), title: '雪夜行', kind: 'novel' }
    })
  ).id;
  chapterA = value(
    author.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: crypto.randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '甲章',
        format: 'txt',
        content: Array.from({ length: 2000 }, () => '雪').join('\n')
      }
    })
  ).id;
  chapterB = value(
    author.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: crypto.randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '乙章',
        format: 'txt',
        content: '晴空万里'
      }
    })
  ).id;

  const client: Omit<
    ChaptaleDesktopApi['creation'],
    'selectPaths' | 'selectPackageSavePath' | 'fileAction' | 'readFile' | 'pathForFile' | 'addFileData'
  > = {
    request: async (method, input) => {
      const result = await author.execute({ method, input: structuredClone(input) });
      if (method === 'searchText' && result.ok) {
        // 保留真实的命中数、截断状态与替换目标，只缩小面板要挂载的命中列表。
        for (const entry of (result.value as TextSearchResult).entries) entry.matches.splice(1);
      }
      return result;
    },
    subscribe: listener => author.subscribe(listener),
    onDisconnected: () => () => {}
  };
  Object.defineProperty(window, 'chaptaleDesktop', { configurable: true, value: { creation: client } });

  pinia = createPinia();
  setActivePinia(pinia);
  creation = useCreationStore();
  await creation.connect();
  await creation.openWork(workId);
  editor = useEditorStore();
  workbench = useWorkbenchStore();
  workbench.searchReplace = true;
});

afterEach(async () => {
  vi.useRealTimers();
  wrapper?.unmount();
  wrapper = undefined;
  disposePinia(pinia);
  author.close();
  Reflect.deleteProperty(window, 'chaptaleDesktop');
  await rm(root, { recursive: true, force: true });
});

it('超过 2000 处展示上限时，全部替换会先保存隐藏命中的脏章，单章替换则保持其他脏章未保存', async () => {
  vi.useFakeTimers();

  // 打开乙章并在未保存缓冲中输入第 2001 处“雪”。
  await editor.openDocument(chapterB);
  const bufferB = editor.getBuffer(chapterB)!;
  bufferB.replaceContent('晴空万里，忽然飘雪');
  editor.updateBuffer(chapterB, bufferB);
  expect(editor.tabs.find(tab => tab.id === chapterB)?.dirty).toBe(true);

  wrapper = mount(WorkSearchPanel, {
    attachTo: document.body,
    props: { workId, visible: true },
    global: {
      plugins: [pinia],
      stubs: { AppTooltip: { props: ['text'], template: '<slot />' } }
    }
  });
  await wrapper.get('input[aria-label="搜索当前作品"]').setValue('雪');
  await wrapper.get('input[aria-label="替换为"]').setValue('雨');
  await vi.advanceTimersByTimeAsync(200);
  await flushPromises();

  expect(wrapper.get('.summary p').text()).toContain('2001 个结果，显示前 2000 处');
  // 展示行只列出了甲章，乙章在第 2001 处被截断。
  expect(wrapper.findAll('.result-title').map(node => node.text())).toEqual(['甲章']);

  // 1. 仅选择甲章替换：不提示乙章未保存，替换甲章后乙章保持未保存。
  await wrapper.get('button[aria-label="替换甲章里的命中"]').trigger('click');
  await flushPromises();
  let dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).not.toContain('有未保存的输入');
  findDialogButton('替换').click();
  await flushPromises();
  expect(readDoc(chapterA).content.match(/雨/g)?.length).toBe(2000);
  expect(readDoc(chapterB).content).toBe('晴空万里');
  expect(editor.tabs.find(tab => tab.id === chapterB)?.dirty).toBe(true);

  // 撤销刚才对甲章的替换，回到 2001 处命中状态，再测“全部替换”。
  await wrapper
    .findAll('button')
    .find(button => button.text().includes('撤销上次替换'))!
    .trigger('click');
  await vi.advanceTimersByTimeAsync(200);
  await flushPromises();
  expect(readDoc(chapterA).content.match(/雪/g)?.length).toBe(2000);

  // 2. 点击“全部替换”：确认框提示有 1 篇未保存，先保存乙章再将 2001 处全部替换。
  await wrapper
    .findAll('button')
    .find(button => button.text().trim() === '全部替换')!
    .trigger('click');
  await flushPromises();
  dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('其中 1 篇有未保存的输入，会先保存。');
  findDialogButton('保存并替换').click();
  await flushPromises();

  expect(readDoc(chapterA).content.match(/雨/g)?.length).toBe(2000);
  expect(readDoc(chapterB).content).toBe('晴空万里，忽然飘雨');
  expect(editor.tabs.find(tab => tab.id === chapterB)?.dirty).toBe(false);
});

import { EditorState } from '@codemirror/state';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Entry } from '@chaptale/creation/contracts';
import { countDocumentStats } from '@chaptale/creation/text';
import type { ScheduledBackupState } from '@chaptale/desktop/bridge';

import { useCloudSyncStore, useScheduledBackupStore } from '@/features/cloud-sync';
import { useCreationStore } from '@/features/creation';
import { useEditorStore, useReadingStore, useReviewStore } from '@/features/editor';
import { useNotificationStore } from '@/features/notifications';
import { useSettingsStore } from '@/features/settings';

import StatusBar from '../StatusBar.vue';

const connectedAt = '2026-11-21T01:43:00Z';
const backupWork = vi.fn().mockResolvedValue({
  ok: true,
  inventory: { missing: [], unlinked: [], damaged: [] },
  skipped: 0,
  uploads: [{ provider: 'onedrive', result: { ok: true } }]
});
const backupNow = vi.fn();
const pickBackup = vi.fn();
const updateSettings = vi.fn();
let wrapper: VueWrapper;

function backupState(patch: Partial<ScheduledBackupState> = {}): ScheduledBackupState {
  return {
    settings: { enabled: true, directory: 'D:/备份', intervalMinutes: 30 },
    lastBackupAt: null,
    folderError: null,
    failures: [],
    notices: [],
    ...patch
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  updateSettings.mockReset();
  updateSettings.mockImplementation(async (patch: { editor?: { wordCountMode?: 'words' | 'characters' } }) => {
    const store = useSettingsStore();
    const next = {
      settings: {
        version: 1 as const,
        theme: store.state?.settings.theme ?? ('light' as const),
        checkUpdatesOnStartup: false,
        editor: {
          autoSave: store.state?.settings.editor?.autoSave ?? false,
          wordCountMode:
            patch.editor?.wordCountMode ?? store.state?.settings.editor?.wordCountMode ?? ('words' as const)
        }
      },
      paths: { rootDir: 'root', settingsPath: 'settings.json' }
    };
    return next;
  });
  window.chaptaleDesktop = {
    settings: {
      getState: async () => ({
        settings: {
          version: 1,
          theme: 'light',
          checkUpdatesOnStartup: false,
          editor: { autoSave: false, wordCountMode: 'words' }
        },
        paths: { rootDir: 'root', settingsPath: 'settings.json' }
      }),
      update: updateSettings
    },
    cloudSync: { backupWork },
    scheduledBackup: { backupNow, pickBackup }
  } as unknown as NonNullable<typeof window.chaptaleDesktop>;
  useSettingsStore().state = {
    settings: {
      version: 1,
      theme: 'light',
      checkUpdatesOnStartup: false,
      editor: { autoSave: false, wordCountMode: 'words' }
    },
    paths: { rootDir: 'root', settingsPath: 'settings.json' }
  };
  useCloudSyncStore().state = { accounts: [], encryptionAvailable: true, authorizing: null, availability: [] };
  useScheduledBackupStore().state = backupState({ settings: { enabled: false, directory: null, intervalMinutes: 30 } });
  useCreationStore().connected = true;
  wrapper = mount(StatusBar, { attachTo: document.body });
});
afterEach(() => {
  wrapper.unmount();
  delete window.chaptaleDesktop;
});

/** 打开左下角的“备份”菜单，返回菜单项。 */
async function openMenu() {
  await wrapper
    .findAll('button')
    .find(button => button.text() === '备份')!
    .trigger('keydown', { key: 'Enter' });
  await flushPromises();
  return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}
const labels = (items: HTMLElement[]) => items.map(item => item.textContent?.trim());

it('没有登录云端账户时不列上传项；备份设置和云端账户分别打开对应分区', async () => {
  let items = await openMenu();
  expect(labels(items)).toEqual([
    '立即备份',
    '打开备份文件夹',
    '从云端恢复…',
    '从本机备份恢复…',
    '备份设置…',
    '云端账户…'
  ]);
  expect(items[1]!.getAttribute('aria-disabled')).toBe('true');

  items[4]!.click();
  await flushPromises();
  expect(useSettingsStore().activeSection).toBe('backup');

  items = await openMenu();
  items[5]!.click();
  await flushPromises();
  expect(useSettingsStore().isOpen).toBe(true);
  expect(useSettingsStore().activeSection).toBe('cloudSync');
});

it('立即备份把结果写进同一条通知；没选文件夹时取消选择不留通知', async () => {
  backupNow.mockResolvedValueOnce(null);
  (await openMenu())[0]!.click();
  await flushPromises();
  expect(backupNow).toHaveBeenCalledTimes(1);
  expect(useNotificationStore().items).toEqual([]);

  useScheduledBackupStore().state = backupState();
  backupNow.mockResolvedValueOnce({
    saved: 1,
    failures: [{ title: 'Dropbox 定时备份失败', message: '网络不可用' }]
  });
  (await openMenu())[0]!.click();
  await flushPromises();
  expect(useNotificationStore().items).toMatchObject([
    { kind: 'error', title: '已在本机备份 1 部作品，部分备份失败', description: 'Dropbox 定时备份失败：网络不可用' }
  ]);
});

it('从本机备份恢复时取消选择，停留在当前界面', async () => {
  pickBackup.mockResolvedValueOnce(null);
  const creation = useCreationStore();
  const showLibrary = vi.spyOn(creation, 'showLibrary');
  (await openMenu())[3]!.click();
  await flushPromises();
  expect(showLibrary).not.toHaveBeenCalled();
});

it('两家都登录时平铺上传目标；选一家就把当前作品上传到那一家', async () => {
  useCloudSyncStore().state!.accounts = [
    { provider: 'dropbox', displayName: '作者', encryption: 'encrypted', connectedAt },
    { provider: 'onedrive', displayName: '作者', encryption: 'encrypted', connectedAt }
  ];
  const creation = useCreationStore();
  creation.works = [{ id: 'w1', title: '雨夜', kind: 'novel', createdAt: 1, updatedAt: 2 }];
  creation.state.activeWorkId = 'w1';
  creation.libraryOpen = false;
  await flushPromises();

  const items = await openMenu();
  expect(labels(items).slice(2, 5)).toEqual([
    '上传《雨夜》到 Dropbox',
    '上传《雨夜》到 OneDrive',
    '上传《雨夜》到全部云端账户'
  ]);

  items[3]!.click();
  await flushPromises();

  expect(backupWork).toHaveBeenCalledExactlyOnceWith({ workId: 'w1', target: 'onedrive' }, expect.any(Function));
});

it('没有打开作品时，上传当前作品的菜单项不可用', async () => {
  useCloudSyncStore().state!.accounts = [
    { provider: 'dropbox', displayName: '作者', encryption: 'encrypted', connectedAt }
  ];
  await flushPromises();

  const upload = (await openMenu())[2]!;

  expect(upload.textContent?.trim()).toBe('上传当前作品到 Dropbox');
  expect(upload.getAttribute('aria-disabled')).toBe('true');
});

function sampleEntry(fields: Partial<Entry> & Pick<Entry, 'id'>): Entry {
  return {
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: fields.id,
    position: 0,
    format: 'markdown',
    fileName: null,
    wordCount: 0,
    charCount: 0,
    revisionId: 'rev-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...fields
  };
}

async function setupWorkWithChapters() {
  const creation = useCreationStore();
  creation.works = [{ id: 'w1', title: '长夜行', kind: 'novel', createdAt: 1, updatedAt: 2 }];
  creation.state.activeWorkId = 'w1';
  creation.libraryOpen = false;
  // 先等待切换作品的 store watcher 完成清理，再注入当前作品的条目与已加载标签。
  await flushPromises();
  creation.entries = [
    sampleEntry({ id: 'vol-1', kind: 'directory', title: '第一卷', format: null }),
    sampleEntry({ id: 'ch-1', parentId: 'vol-1', title: '第一章', wordCount: 12, charCount: 19, format: 'txt' }),
    sampleEntry({
      id: 'ch-2',
      parentId: 'vol-1',
      title: '第二章',
      wordCount: 1200,
      charCount: 1450,
      format: 'markdown'
    }),
    sampleEntry({ id: 'res-1', section: 'resource', title: '林深', wordCount: 300, charCount: 360, format: 'markdown' })
  ];
  const view = creation.viewFor('w1');
  view.groups = [
    { tabs: [{ documentId: 'ch-1', anchor: 0, head: 0, scrollTop: 0, scrollLeft: 0 }], activeDocumentId: 'ch-1' }
  ];
  view.activeGroup = 0;

  const editor = useEditorStore();
  const sample = '“林深，2026年了。”Alice说。';
  Object.assign(window.chaptaleDesktop!, {
    creation: {
      async request(method: string, { documentId }: { documentId: string }) {
        if (method === 'readDraftState') return { ok: true, value: { version: null, draft: null } };
        if (method !== 'readDocument') throw new Error(`意外的作品请求：${method}`);
        const entry = creation.entries.find(item => item.id === documentId)!;
        const content = documentId === 'ch-1' ? sample : '雨'.repeat(entry.wordCount);
        return { ok: true, value: { ...entry, content, attributes: null } };
      }
    }
  });
  await editor.openDocument('ch-1');
  return { creation, editor, sample };
}

it('状态栏展示字数、展开明细弹层，并可快捷切换统计口径', async () => {
  await setupWorkWithChapters();
  await flushPromises();

  const trigger = wrapper.find('button[aria-label="字数统计详情"]');
  expect(trigger.text()).toBe('12 字');

  await trigger.trigger('click');
  await flushPromises();

  const popover = document.body.querySelector<HTMLElement>('.word-count-popover')!;
  expect(popover.textContent).toContain('含标点按词');
  expect(popover.textContent).toContain('非空白全字符');
  expect(popover.textContent).toContain('19');
  expect(popover.textContent).toContain('不含标点');
  expect(popover.textContent).toContain('当前目录 · 第一卷');
  expect(popover.textContent).toContain('1,212 字');
  expect(popover.textContent).toContain('资料区');
  expect(popover.textContent).toContain('300 字');

  const charOption = [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(btn =>
    btn.textContent?.includes('非空白全字符')
  )!;
  charOption.click();
  await flushPromises();

  expect(updateSettings).toHaveBeenCalledWith({ editor: { wordCountMode: 'characters' } });
  expect(trigger.text()).toBe('19 字');
  expect(popover.textContent).toContain('1,469 字');
  expect(popover.textContent).toContain('360 字');
});

it('停笔前打开字数详情，当前章和目录、全书合计都包含刚改过的两章', async () => {
  const { editor } = await setupWorkWithChapters();
  await editor.openDocument('ch-2');
  vi.useFakeTimers();
  try {
    for (const [id, text] of [
      ['ch-1', '雨停了。'],
      ['ch-2', '# 初晴']
    ] as const) {
      editor.selectTab(id);
      const buffer = editor.getBuffer(id)!;
      buffer.replaceContent(text);
      editor.updateBuffer(id, buffer);
    }
    await flushPromises();
    const trigger = wrapper.get('button[aria-label="字数统计详情"]');
    expect(trigger.text()).toBe('1,200 字');
    await trigger.trigger('click');
    await flushPromises();
    expect(trigger.text()).toBe('2 字');
    const rows = document.body.querySelectorAll('.word-count-section dd');
    expect([...rows].map(row => row.textContent)).toEqual(['6 字', '6 字', '300 字']);
  } finally {
    editor.$dispose();
    vi.useRealTimers();
  }
});

it('阅读模式翻到下一章及选中文字时，状态栏同步更新当前章节字数与选区字数', async () => {
  await setupWorkWithChapters();
  const reading = useReadingStore();
  const slot = reading.slotKey(0, 'ch-1');
  reading.remember(slot, { documentId: 'ch-2', offset: 0 });
  reading.setChapter(slot, {
    id: 'ch-2',
    title: '第二章',
    format: 'markdown',
    stats: { words: 1200, characters: 1450, wordsWithoutPunctuation: 1050, paragraphs: 24 }
  });
  await flushPromises();

  const trigger = wrapper.find('button[aria-label="字数统计详情"]');
  expect(trigger.text()).toBe('1,200 字');
  expect(wrapper.find('.document-status').text()).toContain('Markdown');

  reading.setSelection(slot, '雨停了。');
  await flushPromises();
  expect(trigger.text()).toBe('已选 4 / 1,200 字');
});

it('审阅模式显示候选字数及相对正式稿的增减变化，并随作者手改实时更新', async () => {
  await setupWorkWithChapters();
  const review = useReviewStore();
  const currentContent = '雨夜未停。';
  const candidateContent = '雨夜未停，风声渐急。';
  const entrySnapshot = (content: string) => {
    const counts = countDocumentStats(content, 'txt');
    return {
      ...sampleEntry({
        id: 'ch-1',
        parentId: 'vol-1',
        title: '第一章',
        format: 'txt',
        wordCount: counts.words,
        charCount: counts.characters
      }),
      content,
      attributes: null
    };
  };
  review.tabs = [
    {
      key: 's1:ch-1',
      sessionId: 's1',
      workId: 'w1',
      entryId: 'ch-1',
      title: '第一章',
      section: 'manuscript',
      review: {
        change: {
          id: 'chg-1',
          sessionId: 's1',
          workId: 'w1',
          target: 'entry',
          targetId: 'ch-1',
          status: 'pending',
          version: '1',
          order: 1,
          authorEdited: false,
          base: entrySnapshot(currentContent),
          candidate: entrySnapshot(candidateContent),
          conflicts: [],
          updatedAt: 1
        },
        current: entrySnapshot(currentContent),
        candidate: entrySnapshot(candidateContent),
        conflicts: []
      },
      records: [],
      relations: [],
      waiting: new Map(),
      status: 'ready',
      error: '',
      dirty: false,
      busy: false,
      outdated: false,
      generation: 1
    }
  ];
  review.activeId = 's1:ch-1';
  await flushPromises();

  const trigger = wrapper.find('button[aria-label="字数统计详情"]');
  expect(trigger.text()).toBe('10 字 (+5)');

  // 模拟作者在审阅页里手改候选正文
  review.updateState('s1:ch-1', EditorState.create({ doc: '雨停。' }));
  await flushPromises();
  expect(trigger.text()).toBe('3 字 (-2)');
});

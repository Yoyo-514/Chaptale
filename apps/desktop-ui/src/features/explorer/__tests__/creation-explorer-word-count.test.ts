import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Entry } from '@chaptale/creation/contracts';

import { useCreationStore } from '@/features/creation';
import { useEditorStore } from '@/features/editor';
import { useSettingsStore } from '@/features/settings';

import CreationExplorer from '../CreationExplorer.vue';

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

beforeEach(() => {
  setActivePinia(createPinia());
  window.chaptaleDesktop = {
    settings: {
      getState: async () => ({ settings: { theme: 'light', editor: { autoSave: false, wordCountMode: 'words' } } }),
      update: vi.fn()
    }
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
});

afterEach(() => {
  delete window.chaptaleDesktop;
});

it('左栏目录树展示目录子孙文稿小计与千分位字数，并随统计口径切换实时更新', async () => {
  const creation = useCreationStore();
  creation.works = [{ id: 'w1', title: '长夜行', kind: 'novel', createdAt: 1, updatedAt: 2 }];
  creation.state.activeWorkId = 'w1';
  creation.libraryOpen = false;
  creation.entries = [
    sampleEntry({ id: 'vol-1', kind: 'directory', title: '第一卷', format: null, position: 0 }),
    sampleEntry({ id: 'ch-1', parentId: 'vol-1', title: '第一章', wordCount: 1200, charCount: 1500, position: 0 }),
    sampleEntry({ id: 'ch-2', parentId: 'vol-1', title: '第二章', wordCount: 800, charCount: 950, position: 1 }),
    sampleEntry({ id: 'empty-vol', kind: 'directory', title: '未动笔卷', format: null, position: 1 })
  ];
  const view = creation.viewFor('w1');
  view.section = 'manuscript';
  view.manuscript.expandedIds = ['vol-1'];

  const wrapper = mount(CreationExplorer);
  await flushPromises();

  const rowText = (id: string) => wrapper.find(`[data-entry-id="${id}"]`).text();
  expect(rowText('vol-1')).toContain('2,000 字');
  expect(rowText('ch-1')).toContain('1,200 字');
  expect(rowText('empty-vol')).not.toContain('字');

  // 切换到非空白全字符口径后，目录小计与文档行均同步更新
  useSettingsStore().state = {
    settings: {
      version: 1,
      theme: 'light',
      checkUpdatesOnStartup: false,
      editor: { autoSave: false, wordCountMode: 'characters' }
    },
    paths: { rootDir: 'root', settingsPath: 'settings.json' }
  };
  await flushPromises();
  expect(rowText('vol-1')).toContain('2,450 字');
  expect(rowText('ch-1')).toContain('1,500 字');

  // 正在编辑的未保存标签也实时反映在目录树
  useEditorStore().tabs = [
    {
      id: 'ch-1',
      workId: 'w1',
      title: '第一章',
      format: 'markdown',
      attributes: null,
      document: null,
      status: 'ready',
      error: '',
      dirty: true,
      saving: false,
      saveError: '',
      recoveryError: '',
      draftVersion: null,
      recovery: null,
      conflict: null,
      stats: { words: 1300, characters: 1600, wordsWithoutPunctuation: 1100, paragraphs: 10 },
      generation: 1
    }
  ];
  await flushPromises();
  expect(rowText('vol-1')).toContain('2,550 字');
  expect(rowText('ch-1')).toContain('1,600 字');

  wrapper.unmount();
});

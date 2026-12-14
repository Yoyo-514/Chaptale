import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, expect, it } from 'vitest';

import type { LibraryWork, TrashedWork } from '@chaptale/creation/contracts';

import { registerWorkspaceTransitionGuard } from '@/utils/workspace-transition';

import { useCreationStore } from '../../store';
import WorksLibrary from '../WorksLibrary.vue';

const time = Date.UTC(2026, 10, 21);
const good: LibraryWork = { id: 'good', title: '灯塔', kind: 'novel', createdAt: time, updatedAt: time };
const missing: LibraryWork = {
  ...good,
  id: 'missing',
  title: '旧书',
  issue: { kind: 'missing', message: '找不到作品数据库 work.sqlite' }
};
const broken: LibraryWork = {
  ...good,
  id: 'broken',
  title: '远山',
  issue: { kind: 'unavailable', message: '作品数据库损坏，请从备份恢复' }
};
const interrupted: LibraryWork = {
  ...good,
  id: 'interrupted',
  title: '旧渡口',
  issue: {
    kind: 'interrupted',
    message: '可恢复原作品',
    paths: ['C:/作品/旧渡口.before-import-1'],
    recoveryVersion: '原目录版本'
  }
};
const uncertain: LibraryWork = {
  ...good,
  id: 'uncertain',
  title: '故园',
  issue: {
    kind: 'interrupted',
    message: '找到多个作品目录',
    paths: ['C:/作品/故园.before-import-1', 'C:/作品/故园.replaced-2']
  }
};
let wrapper: VueWrapper;

afterEach(() => {
  wrapper.unmount();
  delete window.chaptaleDesktop;
});

async function start(activeWorkId: string | null, trashed: TrashedWork[] = []) {
  const initialized: string[] = [];
  const works = [good, missing, broken, interrupted, uncertain];
  const restored: unknown[] = [];
  window.chaptaleDesktop = {
    agentHost: {
      request: async (method: string, input: { workId: string }) => {
        restored.push(structuredClone({ method, input }));
        const work = works.find(item => item.id === input.workId)!;
        const ready = { ...work, issue: undefined };
        works[works.indexOf(work)] = ready;
        return { work: ready, files: [] };
      }
    },
    creation: {
      subscribe: () => () => {},
      onDisconnected: () => () => {},
      request: async (method: string, input: { workId: string | null }) => {
        if (method === 'readWorkbench') return { ok: true, value: { activeWorkId, works: [] } };
        if (method === 'writeWorkbench') return { ok: true, value: input };
        if (method === 'listTrashedWorks') return { ok: true, value: trashed };
        if (['listPendingChanges', 'listWorkSnapshots'].includes(method)) return { ok: true, value: [] };
        const work = works.find(item => item.id === input.workId);
        if (method === 'initializeWork' && work?.issue?.kind === 'missing') {
          initialized.push(work.id);
          const ready = { ...work, issue: undefined };
          works[works.indexOf(work)] = ready;
          return { ok: true, value: ready };
        }
        if (method === 'snapshot') {
          const cursor = { workId: input.workId, token: null, sequence: 0 };
          if (!work) return { ok: true, value: { kind: 'library', cursor, works: works.slice() } };
          if (work.issue) return { ok: false, error: { code: 'failed', message: work.issue.message } };
          return {
            ok: true,
            value: {
              kind: 'work',
              workId: work.id,
              cursor,
              entries: [],
              records: [],
              relations: [],
              writingGuidelines: work.title
            }
          };
        }
        throw new Error(`意外作品请求：${method}`);
      }
    }
  } as unknown as NonNullable<typeof window.chaptaleDesktop>;
  setActivePinia(createPinia());
  const creation = useCreationStore();
  wrapper = mount(WorksLibrary, { attachTo: document.body });
  await creation.connect();
  await flushPromises();
  return { creation, initialized, restored };
}

async function openRow(title: string) {
  await wrapper
    .findAll('tbody button')
    .find(button => button.text().includes(title))!
    .trigger('click');
  await flushPromises();
}

async function choose(label: string) {
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!.click();
  await flushPromises();
}

it('永久删除前说明会话历史、附件和导入前快照也会移入系统回收站', async () => {
  await start(null, [{ ...good, id: 'trashed', title: '旧港', deletedAt: time }]);
  await wrapper
    .findAll('button')
    .find(button => button.text().startsWith('回收站'))!
    .trigger('click');
  await wrapper
    .findAll('tbody button')
    .find(button => button.text() === '永久删除')!
    .trigger('click');
  await flushPromises();
  const message = document.body.querySelector('[role="alertdialog"]')!.textContent;
  expect(message).toContain('《旧港》');
  expect(message).toContain('导入前快照');
  expect(message).toContain('会话历史和附件');
  expect(message).toContain('系统回收站');
  expect(message).not.toContain('未归属');
  await choose('取消');
  expect(wrapper.get('tbody').text()).toContain('旧港');
});

it('上次作品打不开时返回作品库，逐行列出原因，仍能打开正常作品', async () => {
  const { creation, initialized } = await start(broken.id);
  expect(creation.connected).toBe(true);
  expect(creation.workId).toBeNull();
  expect(creation.libraryOpen).toBe(true);
  expect(wrapper.get('[role="alert"]').text()).toContain('《远山》');
  const rows = wrapper.findAll('tbody tr').map(row => row.text());
  expect(rows.find(row => row.includes(missing.title))).toContain(missing.issue!.message);
  expect(rows.find(row => row.includes(broken.title))).toContain(broken.issue!.message);
  await openRow(broken.title);
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  await openRow(good.title);
  expect(creation.workId).toBe(good.id);
  expect(creation.libraryOpen).toBe(false);
  expect(initialized).toEqual([]);
});

it('缺库启动不自动建库，取消保留原状，明确确认后才打开该作品', async () => {
  const { creation, initialized } = await start(missing.id);
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  await openRow(missing.title);
  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain('《旧书》');
  expect(dialog?.textContent).toContain('空白');
  await choose('取消');
  expect(initialized).toEqual([]);
  expect(creation.libraryOpen).toBe(true);
  await openRow(missing.title);
  await choose('创建空白作品库');
  expect(initialized).toEqual([missing.id]);
  expect(creation.workId).toBe(missing.id);
  expect(creation.workError).toBe('');
  expect(creation.work?.issue).toBeUndefined();
});

it('原目录唯一时先显示位置，取消不移动，确认后只恢复这一版并打开原作', async () => {
  const { creation, initialized, restored } = await start(interrupted.id);
  expect(restored).toEqual([]);
  await openRow(interrupted.title);
  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain('《旧渡口》');
  expect(dialog?.textContent).toContain('C:/作品/旧渡口.before-import-1');
  expect(dialog?.textContent).not.toContain('空白');
  await choose('取消');
  expect(restored).toEqual([]);
  await openRow(interrupted.title);
  await choose('恢复原作品');
  expect(restored).toEqual([
    {
      method: 'restoreWorkSnapshot',
      input: { commandId: expect.any(String), workId: interrupted.id, recoveryVersion: '原目录版本' }
    }
  ]);
  expect(initialized).toEqual([]);
  expect(creation.workId).toBe(interrupted.id);
  expect(creation.workError).toBe('');
  expect(creation.work?.issue).toBeUndefined();
});

it('多个可能的原件只列出位置，不提供空白建库和直接恢复', async () => {
  const { creation, initialized, restored } = await start(null);
  await openRow(uncertain.title);
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('C:/作品/故园.before-import-1');
  expect(dialog?.textContent).toContain('C:/作品/故园.replaced-2');
  expect(dialog?.textContent).not.toMatch(/创建空白作品库|恢复原作品/);
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  expect(creation.workId).toBeNull();
  expect(restored).toEqual([]);
  expect(initialized).toEqual([]);
});

it('切换失败时仍保留当前作品，错误提示点名目标作品', async () => {
  const { creation } = await start(good.id);
  await creation.showLibrary();
  let prompts = 0;
  const off = registerWorkspaceTransitionGuard(async () => {
    prompts++;
    return true;
  });
  try {
    await openRow(broken.title);
    expect(prompts).toBe(0);
  } finally {
    off();
  }
  expect(creation.workId).toBe(good.id);
  expect(creation.writingGuidelines).toBe(good.title);
  expect(creation.libraryOpen).toBe(true);
  expect(creation.workError).toContain('《远山》');
  await openRow(good.title);
  expect(creation.workError).toBe('');
});

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Work } from '@chaptale/creation/contracts';

import { useNotificationStore } from '@/features/notifications';

import { useCreationStore } from '../../store';
import { useWorkPackageStore } from '../work-package';
import WorksLibrary from '../WorksLibrary.vue';

const name = '雨夜_2026-11-21_0143.chaptale';
const path = 'C:/Temp/chaptale-restore-1/backup.chaptale';
const time = Date.UTC(2026, 10, 21);
const work: Work = { id: 'w1', title: '雨夜', kind: 'novel', createdAt: time, updatedAt: time };
const preview = {
  work,
  inventory: { missing: [], unlinked: [], damaged: [] },
  existingTitle: null,
  source: { workId: work.id, version: 'v1' },
  summary: { manuscripts: 1, resources: 0, images: 0 }
};
const inspect = vi.fn();
const install = vi.fn();
const exportWork = vi.fn();
const discardDownload = vi.fn();
let wrapper: VueWrapper;

beforeEach(() => {
  inspect.mockReset().mockResolvedValue({ ok: true, value: preview });
  install.mockReset().mockResolvedValue({ work, files: [] });
  discardDownload.mockReset().mockResolvedValue(undefined);
  window.chaptaleDesktop = {
    creation: {
      selectPackageSavePath: async () => path,
      request: async (method: string, input: unknown) => {
        if (method === 'inspectWorkFiles') return { ok: true, value: { ...preview.inventory, unlinked: extras } };
        if (method === 'exportWorkPackage') return exportWork(input);
        if (method === 'inspectWorkPackage') return inspect(input);
        if (method === 'listWorks') return { ok: true, value: [work] };
        if (method === 'snapshot')
          return {
            ok: true,
            value: { kind: 'library', cursor: { workId: null, sequence: 0, token: null }, works: [work] }
          };
        if (method === 'listWorkSnapshots' || method === 'listTrashedWorks') return { ok: true, value: [] };
        throw new Error(`意外作品请求：${method}`);
      }
    },
    agentHost: { request: install },
    cloudSync: {
      getState: async () => ({
        availability: [{ provider: 'dropbox', configured: true }],
        encryptionAvailable: true,
        accounts: [
          {
            provider: 'dropbox',
            displayName: '作者',
            encryption: 'encrypted',
            connectedAt: new Date(time).toISOString()
          }
        ],
        authorizing: null
      }),
      listBackups: async () => ({ ok: true, backups: [{ id: `/${name}`, name }] }),
      downloadBackup: async () => ({ ok: true, path }),
      discardDownload
    }
  } as unknown as NonNullable<typeof window.chaptaleDesktop>;
  setActivePinia(createPinia());
  useCreationStore().connected = true;
  wrapper = mount(WorksLibrary, { attachTo: document.body });
});
afterEach(() => {
  wrapper.unmount();
  delete window.chaptaleDesktop;
});

async function restoreFromCloud() {
  await wrapper
    .findAll('button')
    .find(button => button.text() === '从云端恢复')!
    .trigger('click');
  await flushPromises();
  document.body.querySelector<HTMLButtonElement>(`button[aria-label="恢复 其他作品包 ${name}（Dropbox）"]`)!.click();
  await flushPromises();
}

it('下载的包在导入期间仍保留，导入完成后清理', async () => {
  const importing = Promise.withResolvers<{ work: Work; files: string[] }>();
  install.mockReturnValueOnce(importing.promise);
  await restoreFromCloud();

  expect(install).toHaveBeenCalledWith(
    'importWorkPackage',
    expect.objectContaining({ path, mode: 'add', source: preview.source })
  );
  expect(discardDownload).not.toHaveBeenCalled();

  importing.resolve({ work, files: [] });
  await flushPromises();
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
});

it.each(['取消', '另存为副本'])('已有同一作品时，点「%s」结束选择并清理下载包', async choice => {
  inspect.mockResolvedValueOnce({ ok: true, value: { ...preview, existingTitle: '旧城' } });
  await restoreFromCloud();

  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('《旧城》');
  expect(dialog.textContent).toContain('《雨夜》');
  expect(dialog.textContent).toContain('作品 ID 相同');
  expect(dialog.textContent).toContain('作品包完整');
  expect(discardDownload).not.toHaveBeenCalled();
  [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === choice)!.click();
  await flushPromises();

  if (choice === '取消') expect(install).not.toHaveBeenCalled();
  else
    expect(install).toHaveBeenCalledWith(
      'importWorkPackage',
      expect.objectContaining({ path, mode: 'copy', source: preview.source })
    );
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
});

async function choose(label: string) {
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  [...dialog.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!.click();
  await flushPromises();
}

it('覆盖目标变化时保留当前工作区和下载包，第二次确认只针对新预览', async () => {
  const creation = useCreationStore();
  creation.state.activeWorkId = work.id;
  inspect.mockResolvedValueOnce({ ok: true, value: { ...preview, existingTitle: '旧城' } });
  const other = { ...work, title: '渡口', id: 'other' };
  const next = { ...preview, work: other, existingTitle: '灯塔', source: { workId: other.id, version: 'v2' } };
  install.mockResolvedValueOnce({ files: [], reconfirm: next }).mockResolvedValueOnce({ work: other, files: [] });
  await restoreFromCloud();
  await choose('覆盖原作品');
  expect(install).toHaveBeenCalledExactlyOnceWith(
    'importWorkPackage',
    expect.objectContaining({ source: preview.source, mode: 'overwrite' })
  );
  expect(creation.workId).toBe(work.id);
  expect(useNotificationStore().items).toHaveLength(0);
  expect(discardDownload).not.toHaveBeenCalled();
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('重新确认');
  expect(dialog.textContent).toContain('《渡口》');
  expect(dialog.textContent).toContain('《灯塔》');
  await choose('覆盖原作品');
  expect(install).toHaveBeenLastCalledWith(
    'importWorkPackage',
    expect.objectContaining({ source: next.source, mode: 'overwrite' })
  );
  expect(install.mock.calls[0]![1].commandId).not.toBe(install.mock.calls[1]![1].commandId);
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
  expect(creation.workId).toBe(work.id);
});

it('来源变化后新包没有本机同 ID 作品，也要重新确认；取消时只清理一次下载', async () => {
  const next = { ...preview, work: { ...work, title: '渡口' }, source: { workId: work.id, version: 'v2' } };
  install.mockResolvedValueOnce({ files: [], reconfirm: next });
  await restoreFromCloud();
  expect(install).toHaveBeenCalledTimes(1);
  expect(discardDownload).not.toHaveBeenCalled();
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('《渡口》');
  expect(dialog.textContent).not.toContain('覆盖原作品');
  await choose('取消');
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
  expect(install).toHaveBeenCalledTimes(1);
});

const extras = [
  { kind: 'resource', name: '草图.png', key: 'r1', size: 100 },
  { kind: 'resource', name: '大纲.txt', key: 'r2', size: 23 },
  { kind: 'attachment', name: '草图.png', key: 'a1', size: 31 }
];
it('手动导出取消时不写包，重新选择只带勾选的文件，发出独立数据', async () => {
  const packages = useWorkPackageStore();
  exportWork.mockResolvedValue({ ok: true, value: { sessions: 0, inventory: preview.inventory } });
  const first = packages.exportFromLibrary(work);
  await flushPromises();
  await choose('取消');
  await first;
  expect(exportWork).not.toHaveBeenCalled();
  const next = packages.exportFromLibrary(work);
  await flushPromises();
  const check = document.body.querySelector<HTMLButtonElement>('[aria-label="会话附件"]')!;
  expect(check.getAttribute('aria-checked')).toBe('false');
  check.click();
  await flushPromises();
  await choose('导出作品包');
  await next;
  expect(structuredClone(exportWork.mock.calls[0]![0])).toEqual({ workId: work.id, path, include: ['a1'] });
});
it('无冲突时也先展示未关联文件，默认跳过，可全选、分组和单选', async () => {
  inspect.mockResolvedValueOnce({
    ok: true,
    value: { ...preview, inventory: { ...preview.inventory, unlinked: extras } }
  });
  await restoreFromCloud();
  expect(install).not.toHaveBeenCalled();
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  const check = (label: string) => dialog.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${label}"]`)!;
  expect(dialog.textContent).toContain('未关联文件');
  expect(check('全选').getAttribute('aria-checked')).toBe('false');
  check('全选').click();
  await flushPromises();
  check('会话附件').click();
  await flushPromises();
  check('大纲.txt').click();
  await flushPromises();
  await choose('导入作品');
  expect(install).toHaveBeenCalledExactlyOnceWith(
    'importWorkPackage',
    expect.objectContaining({ mode: 'add', selection: { include: ['r1'], local: [], reuse: [] } })
  );
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
});

it('同一窗口核对包内缺失和本机原件，只有覆盖才能沿用，未关联文件手动勾选', async () => {
  inspect.mockResolvedValueOnce({
    ok: true,
    value: {
      ...preview,
      existingTitle: '旧城',
      inventory: { ...preview.inventory, missing: [{ kind: 'resource', name: '人物.jpg', key: 'photo' }] },
      reusable: ['photo'],
      localUnlinked: [extras[1]]
    }
  });
  await restoreFromCloud();
  await choose('覆盖原作品');
  expect(install).not.toHaveBeenCalled();
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain('快照');
  expect(dialog.textContent).toContain('作品包不完整');
  expect(dialog.querySelector('[aria-label="沿用本机 人物.jpg"]')?.getAttribute('aria-checked')).toBe('true');
  dialog.querySelector<HTMLButtonElement>('[aria-label="大纲.txt"]')!.click();
  await flushPromises();
  await choose('确认覆盖');
  expect(install).toHaveBeenCalledExactlyOnceWith(
    'importWorkPackage',
    expect.objectContaining({ mode: 'overwrite', selection: { include: [], local: ['r2'], reuse: ['photo'] } })
  );
});

it('作品包检查失败时显示原因并清理下载包', async () => {
  inspect.mockResolvedValueOnce({ ok: false, error: { message: '所选文件不是 Chaptale 作品包' } });
  await restoreFromCloud();

  expect(wrapper.get('[role="alert"]').text()).toContain('所选文件不是 Chaptale 作品包');
  expect(install).not.toHaveBeenCalled();
  expect(discardDownload).toHaveBeenCalledExactlyOnceWith(path);
});

it('从本机备份恢复时导入所选的包，导入后备份文件夹里的原包保留', async () => {
  const local = 'D:/Chaptale 备份/雨夜.chaptale';
  await useWorkPackageStore().chooseImport({ path: local, downloaded: false });
  await flushPromises();

  expect(install).toHaveBeenCalledWith(
    'importWorkPackage',
    expect.objectContaining({ path: local, mode: 'add', source: preview.source })
  );
  expect(discardDownload).not.toHaveBeenCalled();
});

it('导入提交成功但旧目录移入回收站失败时，保留成功提示并另发清理失败通知', async () => {
  install.mockResolvedValueOnce({
    work,
    files: ['C:/works/w1.before-import-1'],
    cleanupFailures: [{ path: 'C:/works/w1.before-import-1', message: '目录被占用' }]
  });
  await useWorkPackageStore().chooseImport({ path: 'D:/雨夜.chaptale', downloaded: false });
  await flushPromises();

  const notifications = useNotificationStore();
  expect(notifications.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'success', title: '已导入《雨夜》' }),
      expect.objectContaining({
        kind: 'error',
        title: '已导入《雨夜》，但部分旧文件未能移入回收站',
        description: expect.stringContaining('C:/works/w1.before-import-1：目录被占用')
      })
    ])
  );
  expect(useWorkPackageStore().error).toBe('');
});

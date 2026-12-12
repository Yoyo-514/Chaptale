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
  existingTitle: null,
  source: { workId: work.id, version: 'v1' },
  summary: { manuscripts: 1, resources: 0, images: 0 }
};
const inspect = vi.fn();
const install = vi.fn();
const discardDownload = vi.fn();
let wrapper: VueWrapper;

beforeEach(() => {
  inspect.mockReset().mockResolvedValue({ ok: true, value: preview });
  install.mockReset().mockResolvedValue({ work, files: [] });
  discardDownload.mockReset().mockResolvedValue(undefined);
  window.chaptaleDesktop = {
    creation: {
      request: async (method: string, input: unknown) => {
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
        accounts: [{ provider: 'dropbox', displayName: '作者', connectedAt: new Date(time).toISOString() }],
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

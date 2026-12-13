import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it } from 'vitest';

import type { Work } from '@chaptale/creation/contracts';

import { useNotificationStore } from '@/features/notifications';

import { useWorkPackageStore } from '../work-package';

const path = 'D:/备份/雨夜.chaptale';
const time = Date.UTC(2026, 10, 21);
const work: Work = { id: 'w1', title: '雨夜', kind: 'novel', createdAt: time, updatedAt: time };
let sessions = 0;

beforeEach(() => {
  window.chaptaleDesktop = {
    creation: {
      selectPackageSavePath: async () => path,
      request: async (method: string) => {
        if (method === 'inspectWorkFiles') return { ok: true, value: { missing: [], unlinked: [], damaged: [] } };
        if (method === 'exportWorkPackage')
          return { ok: true, value: { sessions, inventory: { missing: [], unlinked: [], damaged: [] } } };
        throw new Error(`意外作品请求：${method}`);
      }
    }
  } as unknown as NonNullable<typeof window.chaptaleDesktop>;
  setActivePinia(createPinia());
});
afterEach(() => {
  delete window.chaptaleDesktop;
});

it('导出成功的通知写明包里与 Agent 的会话数，没有会话时只写保存位置', async () => {
  const packages = useWorkPackageStore();
  const notifications = useNotificationStore();
  sessions = 3;
  await packages.exportFromLibrary(work);
  expect(notifications.items.at(-1)).toMatchObject({
    title: '已导出《雨夜》',
    description: `含 3 个与 Agent 的会话\n${path}`
  });

  sessions = 0;
  await packages.exportFromLibrary(work);
  expect(notifications.items.at(-1)).toMatchObject({ title: '已导出《雨夜》', description: path });
  expect(packages.error).toBe('');
});

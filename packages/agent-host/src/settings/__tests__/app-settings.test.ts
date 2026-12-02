import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { builtinWritingInstructions } from '../../instructions/builtin.ts';
import { AppSettingsStore } from '../app-settings.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'chaptale-settings-'));
  dirs.push(dir);
  return dir;
}

describe('AppSettingsStore 并发写入串行化', () => {
  it('并发修改设置字段与授权规则时严格串行，内存、回执与重开磁盘文件一致', async () => {
    const root = await tempDir();
    const settingsFile = join(root, 'settings.json');
    const store = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);

    const [addedA, addedB, skillA, skillB] = await Promise.all([
      store.addToolPermission({
        scope: { kind: 'session', sessionId: 's1' },
        capability: 'fs_read',
        path: join(root, 'dir-a'),
        pathKind: 'directory'
      }),
      store.addToolPermission({
        scope: { kind: 'session', sessionId: 's1' },
        capability: 'fs_read',
        path: join(root, 'dir-b'),
        pathKind: 'directory'
      }),
      store.setGlobalSkillEnabled('alpha', false),
      store.setGlobalSkillEnabled('beta', false),
      store.setDefaultMode('direct'),
      store.saveNamed({ name: '冷峻', entries: [{ name: '基调', role: 'system', text: '克制叙述', enabled: true }] })
    ]);

    expect(addedA).toBe(true);
    expect(addedB).toBe(true);
    expect(skillA).toBe(true);
    expect(skillB).toBe(true);

    const ruleA = store
      .view()
      .toolPermissions.find(item => item.capability === 'fs_read' && item.path.endsWith('dir-a'))!;
    const ruleB = store
      .view()
      .toolPermissions.find(item => item.capability === 'fs_read' && item.path.endsWith('dir-b'))!;

    // 并发撤销规则 A 并添加规则 C，验证两者均完整反映。
    const [, addedC] = await Promise.all([
      store.revokeToolPermission(ruleA.id),
      store.addToolPermission({
        scope: { kind: 'session', sessionId: 's1' },
        capability: 'fs_read',
        path: join(root, 'dir-c'),
        pathKind: 'directory'
      })
    ]);
    expect(addedC).toBe(true);

    const ruleC = store
      .view()
      .toolPermissions.find(item => item.capability === 'fs_read' && item.path.endsWith('dir-c'))!;
    const reopened = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);
    expect(reopened.view()).toEqual(store.view());
    expect(
      reopened
        .view()
        .toolPermissions.map(item => item.id)
        .sort()
    ).toEqual([ruleB.id, ruleC.id].sort());
    expect(reopened.disabledGlobalSkills).toEqual(['alpha', 'beta']);
    expect(reopened.defaultMode).toEqual('direct');
    expect(reopened.view().namedInstructions.map(item => item.name)).toEqual(['冷峻']);
  });
});

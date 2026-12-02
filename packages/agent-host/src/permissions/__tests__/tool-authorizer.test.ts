import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { builtinWritingInstructions } from '../../instructions/builtin.ts';
import type { SessionMcpBridge } from '../../mcp/index.ts';
import { AppSettingsStore } from '../../settings/app-settings.ts';
import { ToolAuthorizer, type ToolPermissionStore } from '../tool-authorizer.ts';

const noopMcp: SessionMcpBridge = {
  extensions: [],
  targets: async () => undefined,
  describeCall: () => undefined,
  dispose: () => undefined
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'chaptale-authorizer-'));
  dirs.push(dir);
  return dir;
}

describe('ToolAuthorizer 与 AppSettingsStore 并发与取消边界', () => {
  it('S9: 规则存储暂停期间取消请求时，不留下持久规则且不放行其他等待项', async () => {
    for (const pauseStage of ['before-write', 'after-write'] as const) {
      const root = await tempDir();
      const cwd = join(root, 'work');
      const refDir = join(root, 'external-ref');
      const settingsFile = join(root, 'settings.json');
      await mkdir(cwd, { recursive: true });
      await mkdir(refDir, { recursive: true });
      await writeFile(join(refDir, 'a.txt'), '甲');
      await writeFile(join(refDir, 'b.txt'), '乙');

      const realStore = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);
      let entered!: () => void;
      let release!: () => void;
      const reached = new Promise<void>(resolve => {
        entered = resolve;
      });
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const pausedStore: ToolPermissionStore = {
        permissionsFor: (sessionId, workId) => realStore.permissionsFor(sessionId, workId),
        async addToolPermission(draft, options) {
          if (pauseStage === 'before-write') {
            entered();
            await gate;
            return realStore.addToolPermission(draft, options);
          }
          // 模拟底层已落盘返回后、上层恢复前发生取消的极端交错窗口。
          const id = await realStore.addToolPermission(draft, options);
          entered();
          await gate;
          return id;
        },
        revokeToolPermission: id => realStore.revokeToolPermission(id)
      };

      const onRulesChanged = vi.fn();
      const authorizer = new ToolAuthorizer({
        rules: pausedStore,
        emit: () => undefined,
        onRulesChanged,
        workExists: () => true
      });
      const scope = { workId: null, mcp: noopMcp, allowsSkillTarget: () => false };

      const controller1 = new AbortController();
      const firstDecision = authorizer.authorize(
        {
          sessionId: 'session-1',
          cwd,
          toolCallId: 'call-1',
          toolName: 'read',
          input: { path: join(refDir, 'a.txt') }
        },
        scope,
        controller1.signal
      );
      const secondDecision = authorizer.authorize(
        {
          sessionId: 'session-1',
          cwd,
          toolCallId: 'call-2',
          toolName: 'read',
          input: { path: join(refDir, 'b.txt') }
        },
        scope,
        undefined
      );

      await vi.waitFor(() => expect(authorizer.pending()).toHaveLength(2));
      const firstApproval = authorizer.pending().find(item => (item.input as { path: string }).path.endsWith('a.txt'))!;
      const secondApproval = authorizer
        .pending()
        .find(item => (item.input as { path: string }).path.endsWith('b.txt'))!;

      const approving = authorizer.approve({ id: firstApproval.id, allow: true, scope: 'session' });
      await reached;

      // 在持久化暂停期间取消第一个请求。
      controller1.abort();
      expect(await firstDecision).toEqual({ allow: false, reason: '调用已取消' });

      // 释放持久化暂停：审批应报错，第二个等待项保持待审，且磁盘与内存均无残留规则。
      release();
      await expect(approving).rejects.toThrow('授权请求已结束');
      expect(onRulesChanged).not.toHaveBeenCalled();
      expect(authorizer.pending().map(item => item.id)).toEqual([secondApproval.id]);
      expect(realStore.view().toolPermissions).toEqual([]);

      const reopened = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);
      expect(reopened.view().toolPermissions).toEqual([]);

      // 清理第二个挂起的请求，避免悬空 Promise。
      authorizer.cancelAll();
      expect(await secondDecision).toEqual({ allow: false, reason: '调用已取消' });
    }
  });

  it('S10: AppSettingsStore 并发修改严格串行，内存、回执与重开磁盘文件一致', async () => {
    const root = await tempDir();
    const settingsFile = join(root, 'settings.json');
    const store = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);

    const [idA, idB, skillA, skillB] = await Promise.all([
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

    expect(idA).toBeTypeOf('string');
    expect(idB).toBeTypeOf('string');
    expect(skillA).toBe(true);
    expect(skillB).toBe(true);

    // 并发撤销规则 A 并添加规则 C，验证两者均完整反映。
    const [, idC] = await Promise.all([
      store.revokeToolPermission(idA!),
      store.addToolPermission({
        scope: { kind: 'session', sessionId: 's1' },
        capability: 'fs_read',
        path: join(root, 'dir-c'),
        pathKind: 'directory'
      })
    ]);
    expect(idC).toBeTypeOf('string');

    const reopened = await AppSettingsStore.open(settingsFile, builtinWritingInstructions);
    expect(reopened.view()).toEqual(store.view());
    expect(
      reopened
        .view()
        .toolPermissions.map(item => item.id)
        .sort()
    ).toEqual([idB!, idC!].sort());
    expect(reopened.disabledGlobalSkills).toEqual(['alpha', 'beta']);
    expect(reopened.defaultMode).toBe('direct');
    expect(reopened.view().namedInstructions.map(item => item.name)).toEqual(['冷峻']);
  });
});

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';

import { type HistoryItem } from '@chaptale/agent-host/protocol';
import type { WorkReplacement } from '@chaptale/creation/contracts';

import {
  setupWorkSession,
  root,
  creation,
  host,
  id,
  workId,
  documentId,
  revisionId,
  value,
  call,
  restartWithTools,
  read,
  pending,
  ownSession,
  observeRequests,
  useSession
} from './work-session-fixture';

setupWorkSession();

async function importInput(path: string, mode: 'copy' | 'overwrite') {
  const { source } = value(await creation.execute({ method: 'inspectWorkPackage', input: { path } }));
  return { commandId: randomUUID(), path, mode, source };
}

it('删除会话时拒绝其全部待审修改、清除查看位置、关闭会话，并返回待移入回收站的历史文件', async () => {
  const runtime = await restartWithTools([]);
  await observeRequests(runtime);
  const edited = await call('work_edit', {
    workId,
    entryId: documentId,
    expectedRevisionId: revisionId,
    oldText: '守城',
    newText: '出城'
  });
  expect(edited.isError).toBe(false);
  host.liveSession(id)!.sessionManager.appendMessage({ role: 'user', content: '改一下序章', timestamp: Date.now() });
  const sessionId = host.snapshot().sessions.find(item => item.id === id)!.sessionId!;
  useSession((await host.execute({ method: 'assignSession', input: { sessionId, workId } })) as string);
  const file = host.liveSession(id)!.sessionFile!;
  expect(pending()).toHaveLength(1);

  // 运行中的会话整体拒绝删除，待审修改保持原状。
  const live = host.liveSession(id)!;
  const send = live.agent.streamFunction;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  live.agent.streamFunction = async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  };
  await host.execute({ method: 'prompt', input: { id, text: '先别删' } });
  await entered.promise;
  await expect(host.execute({ method: 'deleteSessions', input: { sessionIds: [sessionId] } })).rejects.toThrow(
    '有会话正在运行'
  );
  expect(pending()).toHaveLength(1);
  release.resolve();
  await expect.poll(() => host.snapshot().sessions.find(item => item.id === id)!.running).toBe(false);

  value(creation.executeAuthor({ method: 'selectSession', input: { sessionId, workId } }));

  const result = await host.execute({ method: 'deleteSessions', input: { sessionIds: [sessionId] } });

  expect(result).toEqual({ files: [file] });
  const state = value(creation.executeAuthor({ method: 'readSessionState', input: {} }));
  expect(state.selections).toContainEqual({ workId, sessionId: null });
  expect(pending()).toEqual([]);
  expect(host.snapshot().sessions.some(item => item.id === id)).toBe(false);
  expect(read().content).toBe('将军守城。\n城外下雪。\n斥候回营。');
});

it('删除作品时属于它的会话在运行则拒绝；停止后移入作品库回收站、关闭会话，历史仍在作品的会话目录', async () => {
  const runtime = await restartWithTools([]);
  await observeRequests(runtime);
  await ownSession();
  const edited = await call('work_edit', {
    workId,
    entryId: documentId,
    expectedRevisionId: revisionId,
    oldText: '守城',
    newText: '出城'
  });
  expect(edited.isError).toBe(false);
  const sessionId = host.snapshot().sessions.find(item => item.id === id)!.sessionId!;

  const live = host.liveSession(id)!;
  const send = live.agent.streamFunction;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  live.agent.streamFunction = async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  };
  await host.execute({ method: 'prompt', input: { id, text: '继续' } });
  await entered.promise;
  const input = { commandId: randomUUID(), workId };
  await expect(host.execute({ method: 'trashWork', input })).rejects.toThrow('有会话正在运行');
  expect(pending()).toHaveLength(1);
  release.resolve();
  await expect.poll(() => host.snapshot().sessions.find(item => item.id === id)!.running).toBe(false);

  await host.execute({ method: 'trashWork', input });

  expect(pending()).toEqual([]);
  expect(host.snapshot().sessions.some(item => item.id === id)).toBe(false);
  expect(value(creation.executeAuthor({ method: 'listTrashedWorks', input: {} })).map(work => work.id)).toEqual([
    workId
  ]);
  const items = (await host.execute({ method: 'history', input: undefined })) as HistoryItem[];
  expect(items.find(item => item.id === sessionId)?.workId).toBe(workId);
});

it('归入作品移动历史文件并重新打开；运行中拒绝，尚未写盘与已归属的会话不能归入', async () => {
  await observeRequests(await restartWithTools([]));
  const sessions = join(root, 'creation', 'sessions');
  const draft = (await host.execute({
    method: 'create',
    input: { model: { provider: 'offline-tools', id: 'offline' }, workId: null }
  })) as string;
  await expect(host.execute({ method: 'assignSession', input: { sessionId: draft, workId } })).rejects.toThrow(
    '会话还没有内容'
  );

  const session = host.liveSession(id)!;
  session.sessionManager.appendMessage({ role: 'user', content: '归入前的消息', timestamp: Date.now() });
  const sessionId = session.sessionId;
  const original = session.sessionFile!;
  const content = await readFile(original, 'utf8');
  expect(dirname(original)).toBe(join(sessions, 'unassigned'));

  const send = session.agent.streamFunction;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  session.agent.streamFunction = async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  };
  await host.execute({ method: 'prompt', input: { id, text: '继续' } });
  await entered.promise;
  await expect(host.execute({ method: 'assignSession', input: { sessionId, workId } })).rejects.toThrow('会话正在运行');
  release.resolve();
  await expect.poll(() => host.snapshot().sessions.find(item => item.id === id)!.running).toBe(false);
  const settled = await readFile(original, 'utf8');
  expect(settled.startsWith(content)).toBe(true);

  const reopened = (await host.execute({ method: 'assignSession', input: { sessionId, workId } })) as string;
  const view = host.snapshot().sessions.find(item => item.id === reopened)!;
  expect(view).toMatchObject({ sessionId, workId, file: join(sessions, workId, basename(original)) });
  expect(host.snapshot().sessions.filter(item => item.sessionId === sessionId)).toHaveLength(1);
  expect(existsSync(original)).toBe(false);
  expect(await readFile(view.file, 'utf8')).toBe(settled);
  expect(host.liveSession(reopened)!.sessionManager.getCwd()).not.toBe(join(root, 'work'));
  await expect(host.execute({ method: 'assignSession', input: { sessionId, workId } })).rejects.toThrow('已归属作品');
});

it('永久删除作品时关闭其会话，作品目录与会话目录一并交给平台移入回收站', async () => {
  const sessionId = host.snapshot().sessions.find(item => item.id === id)!.sessionId!;
  host.liveSession(id)!.sessionManager.appendMessage({ role: 'user', content: '作品会话', timestamp: Date.now() });
  useSession((await host.execute({ method: 'assignSession', input: { sessionId, workId } })) as string);
  await host.execute({ method: 'trashWork', input: { commandId: randomUUID(), workId } });
  const purged = (await host.execute({ method: 'purgeWork', input: { commandId: randomUUID(), workId } })) as {
    files: string[];
  };
  expect(purged.files.map(file => relative(root, file).replaceAll('\\', '/'))).toEqual(
    expect.arrayContaining([`creation/works/${workId}`, `creation/sessions/${workId}`])
  );
  expect(purged.files).toHaveLength(2);
  expect(host.snapshot().sessions).toEqual([]);
  expect(value(creation.executeAuthor({ method: 'listTrashedWorks', input: {} }))).toEqual([]);
});

it('覆盖确认期间路径改指另一部作品时，返回新预览，原会话和两部作品保持原样', async () => {
  await ownSession();
  const path = join(root, '待确认.chaptale');
  const session = host.liveSession(id)!;
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  const input = await importInput(path, 'overwrite');
  const second = value(
    creation.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '渡口', kind: 'novel' } })
  );
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId: second.id, path } }));
  const result = await host.execute({ method: 'importWorkPackage', input });
  expect(result).toMatchObject({
    files: [],
    reconfirm: { work: { id: second.id }, existingTitle: '渡口', source: { workId: second.id } }
  });
  expect(host.liveSession(id)).toBe(session);
  expect(value(await creation.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
});

it('覆盖导入与恢复导入前版本：属于作品的会话在运行则拒绝；停止后替换内容并关闭会话', async () => {
  const runtime = await restartWithTools([]);
  await observeRequests(runtime);
  await ownSession();
  const path = join(await mkdtemp(join(tmpdir(), 'chaptale-package-')), '作品.chaptale');
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path } }));

  const live = host.liveSession(id)!;
  const send = live.agent.streamFunction;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  live.agent.streamFunction = async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  };
  await host.execute({ method: 'prompt', input: { id, text: '继续' } });
  await entered.promise;
  const input = await importInput(path, 'overwrite');
  await expect(host.execute({ method: 'importWorkPackage', input })).rejects.toThrow(
    '有会话正在运行，停止后才能覆盖作品'
  );
  expect(value(await creation.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
  const copy = (await host.execute({
    method: 'importWorkPackage',
    input: { ...input, commandId: randomUUID(), mode: 'copy' }
  })) as WorkReplacement;
  expect(copy.work.id).not.toBe(workId);
  release.resolve();
  await expect.poll(() => host.snapshot().sessions.find(item => item.id === id)!.running).toBe(false);

  await host.execute({ method: 'importWorkPackage', input });
  expect(host.snapshot().sessions.some(item => item.id === id)).toBe(false);
  expect(value(await creation.execute({ method: 'listWorkSnapshots', input: {} })).map(item => item.workId)).toEqual([
    workId
  ]);
  const restored = (await host.execute({
    method: 'restoreWorkSnapshot',
    input: { commandId: randomUUID(), workId }
  })) as WorkReplacement;
  expect(restored.files).toHaveLength(1);
  expect(value(await creation.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
});

it('覆盖期间只拒绝目标作品的新操作，关闭会话不受限，退出会等已确认的覆盖完成', async () => {
  await ownSession();
  const path = join(root, '作品.chaptale');
  const target = host.snapshot().sessions.find(item => item.id === id)!;
  const other = value(
    creation.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '渡口', kind: 'novel' } })
  );
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  // 导入停在展开作品包之前，相当于大作品解压期间作者还在操作会话。
  const execute = creation.execute.bind(creation);
  const staging = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  creation.execute = (async (command: { method: string }) => {
    if (command.method === 'importWorkPackage') {
      staging.resolve();
      await release.promise;
    }
    return execute(command);
  }) as typeof creation.execute;
  const imported = host.execute({
    method: 'importWorkPackage',
    input: await importInput(path, 'overwrite')
  });
  await staging.promise;
  const model = { provider: 'offline-tools', id: 'offline' };
  try {
    await expect(host.execute({ method: 'create', input: { model, workId } })).rejects.toThrow('正在导入或恢复');
    await expect(host.execute({ method: 'prompt', input: { id, text: '继续' } })).rejects.toThrow('正在导入或恢复');
    await expect(
      host.execute({ method: 'restoreWorkSnapshot', input: { workId, commandId: randomUUID() } })
    ).rejects.toThrow('正在导入或恢复');
    expect(
      creation.executeAuthor({
        method: 'renameEntry',
        input: { workId, entryId: documentId, expectedRevisionId: revisionId, commandId: randomUUID(), title: '别改' }
      })
    ).toMatchObject({ ok: false, error: { message: expect.stringContaining('正在导入或恢复') } });
    await host.execute({ method: 'close', input: { id } });
    await expect(host.execute({ method: 'open', input: { file: target.file } })).rejects.toThrow('正在导入或恢复');
    const opened = await host.execute({ method: 'create', input: { model, workId: other.id } });
    expect(host.snapshot().sessions.map(item => item.id)).toContain(opened);
    const order: string[] = [];
    const committed = imported.then(() => order.push('覆盖'));
    const closed = host.dispose().then(() => order.push('退出'));
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([committed, closed]);
    expect(order).toEqual(['覆盖', '退出']);
    expect(value(await creation.execute({ method: 'listWorkSnapshots', input: {} }))).toMatchObject([{ workId }]);
  } finally {
    release.resolve();
    await imported;
  }
});

it('副本中的会话能只读回看并单独删除，原会话仍可继续', async () => {
  await ownSession();
  const original = host.liveSession(id)!;
  original.sessionManager.appendMessage({ role: 'user', content: '记住雨夜的钟声', timestamp: Date.now() });
  const path = join(root, '含历史.chaptale');
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  const copy = (await host.execute({
    method: 'importWorkPackage',
    input: await importInput(path, 'copy')
  })) as WorkReplacement;
  const list = (await host.execute({ method: 'history', input: undefined })) as HistoryItem[];
  const archived = list.find(item => item.workId === copy.work.id)!;
  expect(archived).toBeDefined();
  const viewId = await host.execute({ method: 'open', input: { file: archived.file } });
  const view = host.snapshot().sessions.find(item => item.id === viewId)!;
  expect(view.readonly?.reason).toBe('archived');
  expect(view.messages.map(message => message.text)).toContain('记住雨夜的钟声');
  expect(await readFile(archived.file)).toEqual(await readFile(original.sessionFile!));
  await expect(host.execute({ method: 'prompt', input: { id: view.id, text: '继续' } })).rejects.toThrow('只读');
  // 换机后再备份一次，只有归档、没有本机会话的作品也要带走历史。
  const secondPath = join(root, '再次导出.chaptale');
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId: copy.work.id, path: secondPath } }));
  const next = (await host.execute({
    method: 'importWorkPackage',
    input: await importInput(secondPath, 'copy')
  })) as WorkReplacement;
  const histories = (await host.execute({ method: 'history', input: undefined })) as HistoryItem[];
  const again = histories.filter(item => item.workId === next.work.id);
  expect(again).toHaveLength(1);
  expect(await readFile(again[0]!.file)).toEqual(await readFile(original.sessionFile!));

  const removed = await host.execute({ method: 'deleteSessions', input: { sessionIds: [archived.id] } });
  expect(removed).toEqual({ files: [archived.file] });
  expect(host.liveSession(id)).toBe(original);
});

it('在原设备覆盖恢复后，仍在本机的会话只列出一次，再次备份也只带一份', async () => {
  await ownSession();
  const file = host.liveSession(id)!.sessionFile!;
  host
    .liveSession(id)!
    .sessionManager.appendMessage({ role: 'user', content: '记住雨夜的钟声', timestamp: Date.now() });
  const path = join(root, '覆盖.chaptale');
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  await host.execute({ method: 'importWorkPackage', input: await importInput(path, 'overwrite') });
  const listed = async (target: string) =>
    ((await host.execute({ method: 'history', input: undefined })) as HistoryItem[]).filter(
      item => item.workId === target
    );
  expect((await listed(workId)).map(item => item.file)).toEqual([file]);

  // 本机会话在备份之后又写了消息：再次备份带走的是本机这份完整记录。
  await appendFile(file, `${JSON.stringify({ type: 'custom', customType: 'probe', id: 'later', parentId: null })}\n`);
  const secondPath = join(root, '覆盖后再导出.chaptale');
  value(await creation.execute({ method: 'exportWorkPackage', input: { workId, path: secondPath } }));
  const copy = (await host.execute({
    method: 'importWorkPackage',
    input: await importInput(secondPath, 'copy')
  })) as WorkReplacement;
  const copied = await listed(copy.work.id);
  expect(copied).toHaveLength(1);
  expect(await readFile(copied[0]!.file)).toEqual(await readFile(file));
});

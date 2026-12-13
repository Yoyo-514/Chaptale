import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

import type {
  BranchView,
  HistoryItem,
  HistorySearchScope,
  HistorySearchSession,
  HostEvent
} from '@chaptale/agent-host/protocol';

import { setupWorkSession, host, id, workId, documentId, ownSession, useSession } from './work-session-fixture';

setupWorkSession();

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

/** 用原生 SessionManager 写入一问一答；pi 在有了 Agent 回复后才把历史写进文件。返回两条消息的 entryId。 */
function exchange(user: string, reply: string, sessionId = id): [string, string] {
  const manager = host.liveSession(sessionId)!.sessionManager;
  return [
    manager.appendMessage({ role: 'user', content: user, timestamp: Date.now() }),
    manager.appendMessage({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '思考里的林婉不搜' },
        { type: 'text', text: reply }
      ],
      api: 'openai-completions',
      provider: 'offline-tools',
      model: 'offline',
      stopReason: 'stop',
      timestamp: Date.now(),
      usage
    })
  ];
}

function search(query: string, scope: HistorySearchScope = 'all') {
  return host.execute({ method: 'searchHistory', input: { query, scope } }) as Promise<HistorySearchSession[]>;
}

async function total(query: string, scope?: HistorySearchScope) {
  return (await search(query, scope)).reduce((sum, session) => sum + session.count, 0);
}

async function historyOf(sessionId = id): Promise<HistoryItem> {
  const sessionKey = host.snapshot().sessions.find(item => item.id === sessionId)!.sessionId;
  const items = (await host.execute({ method: 'history', input: undefined })) as HistoryItem[];
  return items.find(item => item.id === sessionKey)!;
}

it('第一次搜索建立索引，只搜作者消息与 Agent 回复的正文，作者消息附带的选区原文也搜', async () => {
  const [question, answer] = exchange('林婉的婚事放到第几卷？', '让林婉在第三卷嫁给沈霁。');
  const manager = host.liveSession(id)!.sessionManager;
  const quoted = manager.appendMessage({
    role: 'user',
    content: `<editor_context>\n<!--${JSON.stringify({
      workId,
      entryId: documentId,
      title: '序章',
      section: 'manuscript',
      selection: '沈霁站在城门外，等了一夜'
    })}-->\n当前打开：文稿《序章》（entryId: ${documentId}）\n选中原文：\n沈霁站在城门外，等了一夜\n</editor_context>\n\n这段节奏太慢`,
    timestamp: Date.now()
  });
  const events: HostEvent[] = [];
  host.subscribe(event => events.push(event));
  const session = await historyOf();

  const result = await search('林婉');

  expect(events.filter(event => event.kind === 'history-index')).toMatchObject([
    { kind: 'history-index', building: true },
    { kind: 'history-index', building: false }
  ]);
  expect(result).toEqual([
    {
      file: session.file,
      count: 2,
      hits: [
        { entryId: question, role: 'user', snippet: '林婉的婚事放到第几卷？', inSelection: false },
        { entryId: answer, role: 'assistant', snippet: '让林婉在第三卷嫁给沈霁。', inSelection: false }
      ]
    }
  ]);
  expect((await search('城门 等了'))[0]!.hits).toEqual([
    { entryId: quoted, role: 'user', snippet: '沈霁站在城门外，等了一夜', inSelection: true }
  ]);
  expect((await search('节奏'))[0]!.hits).toEqual([
    { entryId: quoted, role: 'user', snippet: '这段节奏太慢', inSelection: false }
  ]);
  expect((await search('节奏 城门'))[0]!.hits).toEqual([
    { entryId: quoted, role: 'user', snippet: '沈霁站在城门外，等了一夜', inSelection: true }
  ]);
  expect(await total('当前打开')).toBe(0);
  expect(await total('思考')).toBe(0);
  expect(events.filter(event => event.kind === 'history-index')).toHaveLength(2);
});

it('之后的搜索只读新增的内容；所有关键词须在同一条消息里，英文按词首匹配', async () => {
  exchange('Linda 回信了吗', '还没有');
  expect(await total('lin')).toBe(1);
  const [later] = exchange('Berlin 的雪下了三天', 'Linda 的回信到了');
  expect(await total('LIN 回信')).toBe(2);
  expect(await total('雪 回信')).toBe(0);
  expect((await search('berlin'))[0]!.hits.map(hit => hit.entryId)).toEqual([later]);
});

it('按范围搜索，会话按最近修改排列；摘录截取命中处前后', async () => {
  exchange('独立会话里的林婉', '好');
  const independent = await historyOf();
  await ownSession();
  exchange(`${'前文'.repeat(30)}林婉${'后文'.repeat(60)}`, '好');
  const owned = await historyOf();

  expect((await search('林婉')).map(session => session.file)).toEqual([owned.file, independent.file]);
  expect((await search('林婉', 'independent')).map(session => session.file)).toEqual([independent.file]);
  const inWork = await search('林婉', { workId });
  expect(inWork.map(session => session.file)).toEqual([owned.file]);
  expect(inWork[0]!.hits[0]!.snippet).toBe(`…${'前文'.repeat(12)}林婉${'后文'.repeat(39)}…`);
});

it('最多列出 200 条命中，并给出总数', async () => {
  for (let index = 0; index < 101; index++) exchange(`林婉 ${index}`, `林婉 ${index}`);

  const [result] = await search('林婉');

  expect(result!.count).toBe(202);
  expect(result!.hits).toHaveLength(200);
});

it('会话归入作品、删除，或历史文件被换掉、有坏行时，索引跟着文件走', async () => {
  exchange('林婉退婚', '好');
  const before = await historyOf();
  expect((await search('退婚')).map(session => session.file)).toEqual([before.file]);

  const reopened = (await host.execute({
    method: 'assignSession',
    input: { sessionId: before.id, workId }
  })) as string;
  useSession(reopened);
  const assigned = await historyOf();
  expect(assigned.file).not.toBe(before.file);
  expect((await search('退婚', { workId })).map(session => session.file)).toEqual([assigned.file]);
  expect(await total('退婚', 'independent')).toBe(0);

  // 坏行跳过，后面的消息照常可搜。
  await appendFile(assigned.file, '{"type":"message",坏行\n');
  exchange('林婉回京', '好');
  expect(await total('回京')).toBe(1);

  // 覆盖导入换上另一台设备的同一会话：前面相同，后面换成更长的另一段。原有的后半段不再命中。
  await host.execute({ method: 'close', input: { id } });
  const lines = (await readFile(assigned.file, 'utf8')).split('\n');
  const kept = lines.slice(
    0,
    lines.findIndex(line => line.includes('坏行'))
  );
  const replaced = {
    type: 'message',
    id: 'other-device',
    parentId: (JSON.parse(kept.at(-1)!) as { id: string }).id,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: `另一台设备上的${'很长'.repeat(200)}`, timestamp: Date.now() }
  };
  await writeFile(assigned.file, `${[...kept, JSON.stringify(replaced)].join('\n')}\n`);
  expect(await total('回京')).toBe(0);
  expect((await search('另一台设备'))[0]!.hits.map(hit => hit.entryId)).toEqual(['other-device']);
  expect(await total('退婚')).toBe(1);

  const { files } = (await host.execute({ method: 'deleteSessions', input: { sessionIds: [assigned.id] } })) as {
    files: string[];
  };
  expect(files).toHaveLength(1);
  // 平台还未清理时，已删除的历史也不能再被检索。
  expect(await total('退婚')).toBe(0);
});

it('命中在另一分支时按历史文件只读查看那条分支，不改动会话和文件', async () => {
  const manager = host.liveSession(id)!.sessionManager;
  const [question, answer] = exchange('林婉退婚', '那就退吧');
  manager.branch(manager.getEntry(question)!.parentId!);
  const [other] = exchange('林婉回京', '好');
  const { file } = await historyOf();
  const before = await readFile(file, 'utf8');

  const [hit] = (await search('退婚'))[0]!.hits;
  const branch = (await host.execute({
    method: 'viewBranch',
    input: { file, entryId: hit!.entryId }
  })) as BranchView;

  expect(branch.leafId).toBe(answer);
  const shown = branch.messages.map(message => message.entryId);
  expect(shown).toEqual(expect.arrayContaining([question, answer]));
  expect(shown).not.toContain(other);
  expect(manager.getLeafId()).not.toBe(answer);
  expect(await readFile(file, 'utf8')).toBe(before);
});

it('编辑后的命中继承最近的作者消息版本；共同历史只列一次，切换后更新当前版本', async () => {
  const manager = host.liveSession(id)!.sessionManager;
  const [, common] = exchange('序章', '灯火');
  await search('灯火');
  const [original, reply] = exchange('留在桥上', '灯火');
  manager.branch(common);
  manager.appendCustomEntry('test-note', {});
  const [edited, second] = exchange('去渡口', '灯火');
  const [nested, third] = exchange('等船', '灯火');
  manager.branch(second);
  const [revised, fourth] = exchange('雇船', '灯火');

  const [result] = await search('灯火');
  expect(result!.hits.map(hit => [hit.entryId, hit.versionId])).toEqual([
    [common, undefined],
    [reply, original],
    [second, edited],
    [third, nested],
    [fourth, revised]
  ]);
  expect(result!.versions).toEqual([
    { entryId: original, index: 1, total: 2, text: '留在桥上', current: false },
    { entryId: edited, index: 2, total: 2, text: '去渡口', current: true },
    { entryId: nested, index: 1, total: 2, text: '等船', current: false },
    { entryId: revised, index: 2, total: 2, text: '雇船', current: true }
  ]);
  manager.branch(reply);
  manager.appendCustomEntry('chaptale-branch-cursor', {});
  const [switched] = await search('灯火');
  expect(switched!.versions!.filter(version => version.current).map(version => version.entryId)).toEqual([original]);
});

it('分叉处的作者消息缺少正文时，该历史仍列出完好回复，但不标注版本', async () => {
  const manager = host.liveSession(id)!.sessionManager;
  const [, parent] = exchange('序章', '开场');
  const [, original] = exchange('留在桥上', '桥上有灯火');
  manager.branch(parent);
  const [damaged, edited] = exchange('去渡口', '渡口有灯火');
  const { file } = await historyOf();
  const lines = (await readFile(file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map(line => {
      const entry = JSON.parse(line);
      if (entry.id !== damaged) return line;
      delete entry.message.content;
      return JSON.stringify(entry);
    });
  await writeFile(file, `${lines.join('\n')}\n`);

  const [result] = await search('灯火');
  expect(result!.hits.map(hit => [hit.entryId, hit.snippet, hit.versionId])).toEqual([
    [original, '桥上有灯火', undefined],
    [edited, '渡口有灯火', undefined]
  ]);
  expect(result!.versions).toBeUndefined();
});

it('出错后撤出上下文、又有后续消息的回复仍能搜到，查看时说明它已不在对话中显示', async () => {
  const manager = host.liveSession(id)!.sessionManager;
  const [, failed] = exchange('林婉的信写到哪了', '林婉的信写到一半');
  manager.appendContextEdit(failed, null);
  exchange('继续', '好');
  const { file } = await historyOf();

  expect((await search('写到一半'))[0]!.hits.map(hit => hit.entryId)).toEqual([failed]);
  await expect(host.execute({ method: 'viewBranch', input: { file, entryId: failed } })).rejects.toThrow(
    '这条消息已不在对话中显示'
  );
});

it('历史搜索索引 @ 引用标题与附件文件名并标注 inMeta', async () => {
  const manager = host.liveSession(id)!.sessionManager;
  const refs = [{ workId, entryId: documentId, title: '山海经异兽考', section: 'resource', kind: 'document' }];
  const atts = [{ id: 'att-1', name: '青铜器纹样.png', mimeType: 'image/png', size: 1024, kind: 'image' }];
  const entryId = manager.appendMessage({
    role: 'user',
    content: `<referenced_entries>\n<!--${JSON.stringify(refs)}-->\n作者引用的作品条目：\n- 资料《山海经异兽考》\n</referenced_entries>\n\n<attachments>\n<!--${JSON.stringify(atts)}-->\n作者附带的会话附件：\n- 青铜器纹样.png\n</attachments>\n\n帮我润色这段描写`,
    timestamp: Date.now()
  });

  const byRef = await search('异兽考');
  expect(byRef[0]!.hits).toEqual([
    expect.objectContaining({ entryId, role: 'user', inSelection: false, inMeta: true })
  ]);
  expect(byRef[0]!.hits[0]!.snippet).toContain('山海经异兽考');

  const byAttachment = await search('青铜器纹样');
  expect(byAttachment[0]!.hits).toEqual([
    expect.objectContaining({ entryId, role: 'user', inSelection: false, inMeta: true })
  ]);
  expect(byAttachment[0]!.hits[0]!.snippet).toContain('青铜器纹样.png');
});

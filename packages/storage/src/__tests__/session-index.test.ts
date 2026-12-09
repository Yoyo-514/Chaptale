import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

import type { CreationRepository, IndexedSessionFile, IndexedSessionMessage } from '@chaptale/creation';
import { searchTerms } from '@chaptale/creation/text';

import { openCreationStorage } from '../index.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function setup(): Promise<{ root: string; repository: CreationRepository }> {
  const root = await mkdtemp(join(tmpdir(), 'chaptale-session-index-'));
  const repository = await openCreationStorage({ rootDir: root });
  cleanup.push(async () => {
    repository.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, repository };
}

const file = (path: string, size = 100): IndexedSessionFile => ({
  path,
  size,
  tailOffset: 0,
  tailHash: 'h',
  lastEntryId: null,
  hasBranches: false,
  modified: size
});
let offset = 0;
const message = (
  entryId: string,
  text: string,
  options: { role?: 'user' | 'assistant'; selection?: string; meta?: string } = {}
): IndexedSessionMessage => ({
  entryId,
  role: options.role ?? 'assistant',
  offset: (offset += 10),
  length: 10,
  text,
  selection: options.selection ?? '',
  ...(options.meta !== undefined && { meta: options.meta })
});

function search(repository: CreationRepository, query: string, paths: string[], limit = 200) {
  const { counts, hits } = repository.sessionIndex.search(searchTerms(query), paths, limit);
  return { counts: Object.fromEntries(counts), hits: hits.map(hit => `${hit.path}:${hit.entryId}`) };
}

it('汉字按字面包含匹配，英文不分大小写按词首匹配，所有关键词须在同一条消息里', async () => {
  const { repository } = await setup();
  repository.sessionIndex.append(
    file('a'),
    [
      message('1', '让林婉在第三卷嫁给沈霁'),
      message('2', '林，婉'),
      message('3', 'Linda 回信了'),
      message('4', 'Berlin 的雪'),
      message('5', '沈霁站在城门外', { role: 'user', selection: '林婉的回信' }),
      message('6', 'café 里'),
      message('7', '请参考这份资料', { role: 'user', meta: '人物卡-沈霁\n城门草图.png' })
    ],
    false
  );
  expect(search(repository, '林婉', ['a']).hits).toEqual(['a:1', 'a:5']);
  expect(search(repository, '林婉 嫁', ['a']).hits).toEqual(['a:1']);
  expect(search(repository, 'lin', ['a']).hits).toEqual(['a:3']);
  expect(search(repository, '城门 回信', ['a']).hits).toEqual(['a:5']);
  expect(search(repository, '城门草图', ['a']).hits).toEqual(['a:7']);
  expect(search(repository, '参考 沈霁', ['a']).hits).toEqual(['a:7']);
  expect(search(repository, 'cafe', ['a']).hits).toEqual([]);
  expect(search(repository, 'CAFÉ', ['a']).hits).toEqual(['a:6']);
});

it('按给定文件的顺序列出命中，数到上限为止，并给出每份文件的命中总数', async () => {
  const { repository } = await setup();
  repository.sessionIndex.append(file('a'), [message('a1', '林婉'), message('a2', '林婉')], false);
  repository.sessionIndex.append(file('b'), [message('b1', '林婉'), message('b2', '沈霁')], false);
  repository.sessionIndex.append(file('c'), [message('c1', '林婉')], false);

  expect(search(repository, '林婉', ['b', 'a'], 2)).toEqual({ counts: { a: 2, b: 1 }, hits: ['b:b1', 'a:a1'] });
});

it('追加只加新消息，重置时换掉原有消息，忘掉的文件不再命中', async () => {
  const { repository } = await setup();
  const { sessionIndex } = repository;
  sessionIndex.append(file('a', 10), [message('1', '林婉')], false);
  sessionIndex.append(file('a', 20), [message('2', '林婉回信')], false);
  expect(search(repository, '林婉', ['a']).hits).toEqual(['a:1', 'a:2']);
  expect(sessionIndex.files()).toEqual([file('a', 20)]);

  sessionIndex.append(file('a', 5), [message('3', '林婉退婚')], true);
  expect(search(repository, '林婉', ['a']).hits).toEqual(['a:3']);

  sessionIndex.forget(['a']);
  expect(sessionIndex.files()).toEqual([]);
  expect(search(repository, '林婉', ['a']).hits).toEqual([]);
});

it('索引结构版本不符时删掉重建', async () => {
  const { root, repository } = await setup();
  repository.sessionIndex.append(file('a'), [message('1', '林婉')], false);
  repository.close();
  const database = new Database(join(root, 'session-index.sqlite'));
  database.pragma('user_version = 99');
  database.close();

  const reopened = await openCreationStorage({ rootDir: root });
  cleanup.unshift(async () => reopened.close());
  expect(reopened.sessionIndex.files()).toEqual([]);
  reopened.sessionIndex.append(file('b'), [message('2', '林婉')], false);
  expect(search(reopened, '林婉', ['b']).hits).toEqual(['b:2']);
});

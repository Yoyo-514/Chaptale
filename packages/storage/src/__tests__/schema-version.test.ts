import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';

import { openCreationStorage, SchemaVersionError } from '../index.ts';
import { prepareSchema, type SchemaPlan } from '../schema.ts';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function root() {
  const dir = await mkdtemp(join(tmpdir(), 'chaptale-schema-'));
  roots.push(dir);
  return dir;
}
function version(file: string) {
  const database = new Database(file, { readonly: true });
  try {
    return database.pragma('user_version', { simple: true });
  } finally {
    database.close();
  }
}
function setVersion(file: string, statement: string) {
  const database = new Database(file);
  database.exec(statement);
  database.close();
}
async function withWork(rootDir: string) {
  const app = new CreationApplication(await openCreationStorage({ rootDir }));
  const work = app.executeAuthor({
    method: 'createWork',
    input: { commandId: randomUUID(), title: '长夜行', kind: 'novel' }
  });
  if (!work.ok) throw new Error(work.error.message);
  const entry = app.executeAuthor({
    method: 'createEntry',
    input: {
      commandId: randomUUID(),
      workId: work.value.id,
      parentId: null,
      section: 'manuscript',
      kind: 'document',
      title: '第一章',
      format: 'txt',
      content: '夜里下着雨。'
    }
  });
  if (!entry.ok) throw new Error(entry.error.message);
  app.close();
  return { workId: work.value.id, file: join(rootDir, 'works', work.value.id, 'work.sqlite') };
}

it('创建作品返回前已经建好作品库，初始化失败时作品列表不留下空壳', async () => {
  const dir = await root();
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  const create = (title: string) =>
    app.executeAuthor({
      method: 'createWork',
      input: { commandId: randomUUID(), title, kind: 'novel' }
    });
  try {
    const first = create('新书');
    if (!first.ok) throw new Error(first.error.message);
    const file = join(dir, 'works', first.value.id, 'work.sqlite');
    expect(existsSync(file)).toBe(true);
    expect(version(file)).toBeGreaterThan(0);
    await rename(join(dir, 'works'), join(dir, '移走的作品目录'));
    await writeFile(join(dir, 'works'), '目录不可用');
    expect(create('创建失败')).toMatchObject({ ok: false });
    expect(app.executeAuthor({ method: 'listWorks', input: {} })).toMatchObject({
      ok: true,
      value: [{ id: first.value.id }]
    });
  } finally {
    app.close();
  }
});

it('建库后本机回执提交失败，撤回新目录与登记，原命令可重试', async () => {
  const dir = await root();
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  const file = join(dir, 'library.sqlite');
  const input = { commandId: randomUUID(), title: '灯塔', kind: 'novel' as const };
  try {
    setVersion(
      file,
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, '登记失败'); END"
    );
    expect(app.executeAuthor({ method: 'createWork', input })).toMatchObject({
      ok: false,
      error: { message: '登记失败' }
    });
    expect(app.executeAuthor({ method: 'listWorks', input: {} })).toEqual({ ok: true, value: [] });
    expect(await readdir(join(dir, 'works'))).toEqual([]);
    setVersion(file, 'DROP TRIGGER fail_receipt');
    const retried = app.executeAuthor({ method: 'createWork', input });
    if (!retried.ok) throw new Error(retried.error.message);
    expect(await readdir(join(dir, 'works'))).toEqual([retried.value.id]);
  } finally {
    app.close();
  }
});

it('缺库作品的打开、写入和导出都不会建空库，确认初始化只对仍缺库的记录生效', async () => {
  const dir = await root();
  const { workId, file } = await withWork(dir);
  const original = `${file}.original`;
  await rename(file, original);
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  const initialize = () => app.executeAuthor({ method: 'initializeWork', input: { workId, commandId: randomUUID() } });
  try {
    expect(app.executeAuthor({ method: 'snapshot', input: { workId } })).toMatchObject({ ok: false });
    expect(
      app.executeAuthor({
        method: 'writeWritingGuidelines',
        input: { workId, commandId: randomUUID(), writingGuidelines: '新要求' }
      })
    ).toMatchObject({ ok: false });
    expect(
      await app.execute({ method: 'exportWorkPackage', input: { workId, path: join(dir, '空包.chaptale') } })
    ).toMatchObject({ ok: false });
    expect(existsSync(file)).toBe(false);
    await rename(original, file);
    expect(initialize()).toMatchObject({ ok: false, error: { message: expect.stringContaining('已有作品数据库') } });
    expect(app.executeAuthor({ method: 'listEntries', input: { workId } })).toMatchObject({
      ok: true,
      value: [{ title: '第一章' }]
    });
  } finally {
    app.close();
  }
});

it('历史空作品经作者确认后按原 ID 初始化，同一命令重试不会覆盖后来写的内容', async () => {
  const dir = await root();
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  const workId = randomUUID();
  setVersion(
    join(dir, 'library.sqlite'),
    `INSERT INTO works VALUES ('${workId}', '旧书', 'novel', 1700000000000, 1700000000000)`
  );
  const input = { workId, commandId: randomUUID() };
  try {
    expect(app.executeAuthor({ method: 'snapshot', input: { workId: null } })).toMatchObject({
      ok: true,
      value: { works: [{ id: workId, issue: { kind: 'missing' } }] }
    });
    const created = app.executeAuthor({ method: 'initializeWork', input });
    expect(created).toMatchObject({ ok: true, value: { id: workId, title: '旧书' } });
    expect(
      app.executeAuthor({
        method: 'writeWritingGuidelines',
        input: { workId, commandId: randomUUID(), writingGuidelines: '保留' }
      })
    ).toMatchObject({ ok: true });
    expect(app.executeAuthor({ method: 'initializeWork', input })).toEqual(created);
    expect(app.executeAuthor({ method: 'snapshot', input: { workId } })).toMatchObject({
      ok: true,
      value: { entries: [], writingGuidelines: '保留' }
    });
  } finally {
    app.close();
  }
});

it.each([
  ['损坏', '损坏'],
  ['零字节', '为空'],
  ['过新', '请升级应用']
])('作品库%s时只标记该作品，其他作品仍然能打开和备份', async (problem, reason) => {
  const dir = await root();
  const broken = await withWork(dir);
  const good = await withWork(dir);
  if (problem === '过新') setVersion(broken.file, 'PRAGMA user_version = 999');
  else await writeFile(broken.file, problem === '损坏' ? '损坏的作品库' : '');
  const before = await readFile(broken.file);
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  try {
    const library = app.executeAuthor({ method: 'snapshot', input: { workId: null } });
    expect(library).toMatchObject({
      ok: true,
      value: {
        works: expect.arrayContaining([
          expect.objectContaining({
            id: broken.workId,
            issue: { kind: 'unavailable', message: expect.stringContaining(reason) }
          }),
          expect.objectContaining({ id: good.workId })
        ])
      }
    });
    expect(app.executeAuthor({ method: 'listEntries', input: { workId: broken.workId } })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(reason) }
    });
    expect(
      app.executeAuthor({ method: 'initializeWork', input: { workId: broken.workId, commandId: randomUUID() } })
    ).toMatchObject({ ok: false });
    expect(app.executeAuthor({ method: 'snapshot', input: { workId: good.workId } })).toMatchObject({
      ok: true,
      value: { entries: [{ title: '第一章' }] }
    });
    expect(await app.execute({ method: 'listWorkBackupSources', input: {} })).toMatchObject({
      ok: true,
      value: expect.arrayContaining([
        expect.objectContaining({ workId: broken.workId, error: expect.any(String) }),
        expect.objectContaining({ workId: good.workId, modifiedAt: expect.any(Number) })
      ])
    });
    expect(await readFile(broken.file)).toEqual(before);
  } finally {
    app.close();
  }
});

/** 恢复真实第 1/2 版的审阅表形状，用于验证结构升级。 */
const legacyReviewSchema = `
  DROP TABLE review_results;
  DROP TABLE review_batch_intents;
  CREATE TABLE delivery_intents (
    commandId TEXT PRIMARY KEY,
    input TEXT NOT NULL
  ) STRICT;
  CREATE TABLE delivery_groups (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    sessionId TEXT NOT NULL,
    value TEXT NOT NULL
  ) STRICT;
  CREATE INDEX delivery_groups_session ON delivery_groups(sessionId, sequence DESC);
`;

it('历史本机库与作品库逐版升级到当前版本时清理退场结构与旧布局缓存，保留既有内容并留下备份', async () => {
  const dir = await root();
  const { workId, file } = await withWork(dir);
  const currentVersion = version(join(dir, 'library.sqlite')) as number;
  const currentWorkVersion = version(file) as number;
  expect(currentVersion).toBeGreaterThanOrEqual(4);
  expect(currentWorkVersion).toBeGreaterThanOrEqual(3);
  const library = join(dir, 'library.sqlite');
  const sessionId = randomUUID();
  setVersion(
    library,
    legacyReviewSchema +
      `PRAGMA user_version = 1; CREATE TABLE session_assignments (
      sessionId TEXT PRIMARY KEY,
      workId TEXT NOT NULL REFERENCES works(id)
    ) STRICT; INSERT INTO session_assignments VALUES ('${sessionId}', '${workId}');
    INSERT INTO session_selections VALUES ('${workId}', '${sessionId}');
    INSERT OR REPLACE INTO workbench_state (id, state) VALUES (1, '{"legacy":true}')`
  );
  setVersion(
    file,
    'DROP TABLE image_generations; DROP TABLE work_settings; ALTER TABLE entries DROP COLUMN charCount; PRAGMA user_version = 1'
  );
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  expect(app.executeAuthor({ method: 'listWorks', input: {} })).toMatchObject({ ok: true, value: [{ id: workId }] });
  expect(app.executeAuthor({ method: 'readSessionState', input: {} })).toEqual({
    ok: true,
    value: { selections: [{ workId, sessionId }] }
  });
  expect(app.executeAuthor({ method: 'readWorkbench', input: {} })).toEqual({
    ok: true,
    value: { activeWorkId: null, works: [] }
  });
  expect(app.executeAuthor({ method: 'readWritingGuidelines', input: { workId } })).toEqual({
    ok: true,
    value: ''
  });
  expect(
    app.executeAuthor({
      method: 'writeWritingGuidelines',
      input: { commandId: randomUUID(), workId, writingGuidelines: '第三人称限知视角。' }
    })
  ).toEqual({ ok: true, value: { writingGuidelines: '第三人称限知视角。' } });
  app.close();
  expect(version(library)).toBe(currentVersion);
  expect(version(file)).toBe(currentWorkVersion);
  expect(existsSync(`${library}.v1.bak`)).toBe(true);
  expect(existsSync(`${file}.v1.bak`)).toBe(true);
  const database = new Database(library, { readonly: true });
  expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'session_assignments'").all()).toEqual([]);
  database.close();
});

it('v0.2.0（第 2 版）作品库无损升级到当前版本，补建 image_generations、charCount 并重算字数', async () => {
  const dir = await root();
  const { workId, file } = await withWork(dir);
  const setup = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  setup.executeAuthor({
    method: 'writeWritingGuidelines',
    input: { commandId: randomUUID(), workId, writingGuidelines: '保持冷峻克制。' }
  });
  const md = setup.executeAuthor({
    method: 'createEntry',
    input: {
      commandId: randomUUID(),
      workId,
      parentId: null,
      section: 'manuscript',
      kind: 'document',
      title: '第二章',
      format: 'markdown',
      content: '## 雨夜\n“林深，2026年了。”Alice说。[见注](https://a.com)'
    }
  });
  if (!md.ok) throw new Error(md.error.message);
  setup.close();
  // 模拟 v0.2.0 发布的第 2 版作品库：已有 work_settings，没有 image_generations 与 charCount，且存着旧口径字数。
  setVersion(
    file,
    'DROP TABLE image_generations; ALTER TABLE entries DROP COLUMN charCount; UPDATE entries SET wordCount = 1; PRAGMA user_version = 2'
  );

  const upgraded = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  expect(upgraded.executeAuthor({ method: 'readWritingGuidelines', input: { workId } })).toEqual({
    ok: true,
    value: '保持冷峻克制。'
  });
  expect(upgraded.executeAuthor({ method: 'listEntries', input: { workId } })).toMatchObject({
    ok: true,
    value: [
      { title: '第一章', wordCount: 6, charCount: 6 },
      { title: '第二章', wordCount: 16, charCount: 23 }
    ]
  });
  const revisions = upgraded.executeAuthor({
    method: 'listRevisions',
    input: { workId, documentId: md.value.id }
  });
  expect(revisions).toMatchObject({ ok: true, value: [{ wordCount: 16, charCount: 23 }] });
  upgraded.close();
  expect(version(file)).toBe(4);
  expect(existsSync(`${file}.v2.bak`)).toBe(true);
  const database = new Database(file, { readonly: true });
  expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'image_generations'").all()).toEqual([
    { name: 'image_generations' }
  ]);
  database.close();
});

it('没有版本记录的已有库结构一致时认作第 1 版并保留内容；结构不一致时拒绝打开', async () => {
  const dir = await root();
  const { workId, file } = await withWork(dir);
  const currentVersion = version(join(dir, 'library.sqlite')) as number;
  const currentWorkVersion = version(file) as number;
  // 版本机制之前的本机库与作品库都是第 1 版结构。
  setVersion(
    join(dir, 'library.sqlite'),
    legacyReviewSchema +
      `PRAGMA user_version = 0; CREATE TABLE session_assignments (
      sessionId TEXT PRIMARY KEY,
      workId TEXT NOT NULL REFERENCES works(id)
    ) STRICT`
  );
  setVersion(
    file,
    'DROP TABLE image_generations; DROP TABLE work_settings; ALTER TABLE entries DROP COLUMN charCount; PRAGMA user_version = 0'
  );
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  const listed = app.executeAuthor({ method: 'listEntries', input: { workId } });
  expect(listed).toMatchObject({ ok: true, value: [{ title: '第一章' }] });
  app.close();
  expect(version(join(dir, 'library.sqlite'))).toBe(currentVersion);
  expect(version(file)).toBe(currentWorkVersion);

  setVersion(
    file,
    'DROP TABLE image_generations; DROP TABLE work_settings; ALTER TABLE entries DROP COLUMN charCount; PRAGMA user_version = 0; ALTER TABLE entries ADD COLUMN extra TEXT'
  );
  const reopened = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  expect(reopened.executeAuthor({ method: 'listEntries', input: { workId } })).toEqual({
    ok: false,
    error: { code: 'failed', message: '作品库没有结构版本记录，且与第 1 版结构不一致，无法打开' }
  });
  reopened.close();
});

it('版本更新的库拒绝打开：作品库只影响该作品，本机库让启动失败', async () => {
  const dir = await root();
  const { workId, file } = await withWork(dir);
  setVersion(file, 'PRAGMA user_version = 9');
  const app = new CreationApplication(await openCreationStorage({ rootDir: dir }));
  expect(app.executeAuthor({ method: 'listWorks', input: {} })).toMatchObject({ ok: true, value: [{ id: workId }] });
  expect(app.executeAuthor({ method: 'listEntries', input: { workId } })).toMatchObject({
    ok: false,
    error: { message: '作品库由更新版本的 Chaptale 创建（结构第 9 版），请升级应用后打开' }
  });
  app.close();
  expect(version(file)).toBe(9);

  setVersion(join(dir, 'library.sqlite'), 'PRAGMA user_version = 9');
  const opening = openCreationStorage({ rootDir: dir });
  await expect(opening).rejects.toBeInstanceOf(SchemaVersionError);
  await expect(opening).rejects.toThrow('本机库由更新版本的 Chaptale 创建（结构第 9 版），请升级应用后打开');
});

const plan = (migrations: SchemaPlan['migrations']): SchemaPlan => ({
  label: '测试库',
  create: database => database.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL) STRICT'),
  migrations
});

it('旧版本先留备份再逐版迁移；空库直接建到当前版本', async () => {
  const file = join(await root(), 'test.sqlite');
  const database = new Database(file);
  prepareSchema(database, file, plan([]));
  database.prepare('INSERT INTO notes VALUES (?, ?)').run('a', '旧内容');
  const upgraded = plan([
    db => db.exec("ALTER TABLE notes ADD COLUMN tag TEXT NOT NULL DEFAULT ''"),
    db => db.exec("UPDATE notes SET tag = '二'")
  ]);
  prepareSchema(database, file, upgraded);
  expect(database.pragma('user_version', { simple: true })).toBe(3);
  expect(database.prepare('SELECT text, tag FROM notes').all()).toEqual([{ text: '旧内容', tag: '二' }]);
  database.close();
  const backup = new Database(`${file}.v1.bak`, { readonly: true });
  expect(backup.pragma('user_version', { simple: true })).toBe(1);
  expect(backup.prepare('SELECT * FROM notes').all()).toEqual([{ id: 'a', text: '旧内容' }]);
  backup.close();

  const freshFile = join(await root(), 'fresh.sqlite');
  const fresh = new Database(freshFile);
  prepareSchema(fresh, freshFile, upgraded);
  expect(fresh.pragma('user_version', { simple: true })).toBe(3);
  expect(fresh.prepare("SELECT name FROM pragma_table_info('notes')").pluck().all()).toEqual(['id', 'text', 'tag']);
  fresh.close();
  expect(existsSync(`${freshFile}.v1.bak`)).toBe(false);
});

it('迁移中途失败时整体回滚，原库内容与版本不变', async () => {
  const file = join(await root(), 'test.sqlite');
  const database = new Database(file);
  prepareSchema(database, file, plan([]));
  database.prepare('INSERT INTO notes VALUES (?, ?)').run('a', '旧内容');
  const failing = plan([
    db => db.exec("ALTER TABLE notes ADD COLUMN tag TEXT NOT NULL DEFAULT ''"),
    db => db.exec('INSERT INTO missing VALUES (1)')
  ]);
  expect(() => prepareSchema(database, file, failing)).toThrow(
    /^测试库从第 1 版升级失败，原库未改动：no such table: missing$/
  );
  expect(database.pragma('user_version', { simple: true })).toBe(1);
  expect(database.prepare("SELECT name FROM pragma_table_info('notes')").pluck().all()).toEqual(['id', 'text']);
  database.close();
});

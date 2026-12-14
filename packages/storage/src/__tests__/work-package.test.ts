import Database from 'better-sqlite3';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, Entry, Work } from '@chaptale/creation/contracts';

import { openCreationStorage } from '../index.ts';
import {
  damagePackage,
  editPackageContent,
  packageSegments,
  toFormat4Package,
  toPlainPackage
} from './fixtures/package.ts';
import { application, value } from './fixtures/review.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), 'chaptale-package-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function open(rootDir: string) {
  const app = new CreationApplication(await openCreationStorage({ rootDir }));
  cleanup.push(async () => app.close());
  return app;
}
function ok<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** 一部有正文与资料图片的作品。 */
async function source() {
  const rootDir = await temp();
  const app = await open(rootDir);
  const author = <T>(method: string, input: object) =>
    ok(app.executeAuthor({ method, input: { commandId: randomUUID(), ...input } } as never) as CreationResult<T>);
  const work = author<Work>('createWork', { title: '长夜行', kind: 'novel' });
  author('writeWritingGuidelines', { workId: work.id, writingGuidelines: '使用第三人称限知视角，语言平实克制。' });
  const chapter = author<Entry>('createEntry', {
    workId: work.id,
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: '第一章',
    format: 'txt',
    content: '夜里下着雨。'
  });
  const image = join(rootDir, '城门.png');
  await writeFile(image, Buffer.from([137, 80, 78, 71, 1, 2, 3]));
  ok(
    await app.execute({
      method: 'addFiles',
      input: { commandId: randomUUID(), workId: work.id, parentId: null, paths: [image] }
    })
  );
  /** 按当前修订改写第一章。 */
  const save = (content: string) => {
    const current = ok(
      app.executeAuthor({ method: 'readDocument', input: { workId: work.id, documentId: chapter.id } })
    );
    author('saveDocument', {
      workId: work.id,
      documentId: chapter.id,
      expectedRevisionId: current.revisionId,
      title: '第一章',
      format: 'txt',
      content
    });
  };
  return { rootDir, app, work, chapter, author, save };
}
it('定时备份的改动时间跟踪作品资源目录里的删除，排除检索向量', async () => {
  const { rootDir, app, work } = await source();
  const readSources = () => app.execute({ method: 'listWorkBackupSources', input: {} });
  const before = await readSources();
  expect(before).toMatchObject({ ok: true, value: [{ workId: work.id, modifiedAt: expect.any(Number) }] });

  const workDir = join(rootDir, 'works', work.id);
  const vector = join(workDir, 'vectors.sqlite');
  await writeFile(vector, '可以重建的向量');
  const changedAt = new Date('2099-09-08T01:02:03Z');
  await utimes(vector, changedAt, changedAt);
  expect(await readSources()).toEqual(before);

  const resources = join(workDir, 'files');
  const [attachmentDir] = readdirSync(resources);
  await rm(join(resources, attachmentDir!), { recursive: true });
  await utimes(resources, changedAt, changedAt);
  expect(await readSources()).toMatchObject({
    ok: true,
    value: [{ workId: work.id, modifiedAt: changedAt.getTime(), skipped: 0 }]
  });
});

it('备份来源按最近编辑排序，文件时间和单部作品的目录故障不改变顺序', async () => {
  const { rootDir, app, work, author } = await source();
  const other = author<Work>('createWork', { title: '渡口', kind: 'novel' });
  author('writeWritingGuidelines', { workId: other.id, writingGuidelines: '用第一人称。' });
  const editedAt = Date.parse('2098-01-02T00:00:00Z');
  const touched = new Date('2099-01-01T00:00:00Z');
  // 两部作品的编辑时间都晚于本机登记时间；后编辑的《长夜行》应在前面。
  for (const [id, time] of [
    [work.id, editedAt],
    [other.id, editedAt - 1000]
  ] as const) {
    const db = new Database(join(rootDir, 'works', id, 'work.sqlite'));
    db.prepare('UPDATE work_settings SET updatedAt = ?').run(time);
    db.close();
  }
  await utimes(join(rootDir, 'works', other.id, 'work.sqlite'), touched, touched);
  const sources = async () => ok(await app.execute({ method: 'listWorkBackupSources', input: {} }));
  const before = await sources();
  expect(before).toMatchObject([
    { workId: work.id, modifiedAt: editedAt },
    { workId: other.id, modifiedAt: touched.getTime() }
  ]);

  await writeFile(join(rootDir, 'works', work.id, 'history'), '同名文件占用了历史目录');
  expect(await sources()).toEqual([{ workId: work.id, error: expect.stringContaining('《长夜行》') }, before[1]]);
});

async function exportPackage(app: CreationApplication, workId: string) {
  const path = join(await temp(), '长夜行.chaptale');
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId, path } }));
  return path;
}
async function importPackage(app: CreationApplication, path: string, mode: 'add' | 'copy' | 'overwrite' = 'add') {
  const info = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  return app.execute({
    method: 'importWorkPackage',
    input: { commandId: randomUUID(), path, source: info.source, mode }
  });
}
async function contents(app: CreationApplication, workId: string) {
  const entries = ok(app.executeAuthor({ method: 'listEntries', input: { workId } }));
  const file = entries.find(entry => entry.kind === 'file')!;
  const located = ok(await app.execute({ method: 'locateFile', input: { workId, entryId: file.id, trashed: false } }));
  const document = entries.find(entry => entry.kind === 'document')!;
  return {
    titles: entries.map(entry => entry.title).sort(),
    text: ok(app.executeAuthor({ method: 'readDocument', input: { workId, documentId: document.id } })).content,
    writingGuidelines: ok(app.executeAuthor({ method: 'readWritingGuidelines', input: { workId } })),
    image: [...(await readFile(located.path))]
  };
}
const workDirs = (rootDir: string, workId: string) =>
  readdirSync(join(rootDir, 'works'))
    .filter(name => name.startsWith(workId))
    .sort();

it('导出的作品包导入到另一作品库时按原 ID 加入，正文与资料文件一致', async () => {
  const { app, work } = await source();
  const path = await exportPackage(app, work.id);
  const target = await open(await temp());
  expect(ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }))).toMatchObject({
    work: { id: work.id, title: '长夜行', kind: 'novel' },
    existingTitle: null,
    summary: { manuscripts: 1, resources: 1, images: 1 }
  });
  expect(ok(await importPackage(target, path))).toMatchObject({
    work: { id: work.id, title: '长夜行', kind: 'novel' },
    files: []
  });
  expect(await contents(target, work.id)).toEqual(await contents(app, work.id));
  expect(await contents(target, work.id)).toMatchObject({
    titles: ['城门.png', '第一章'],
    text: '夜里下着雨。',
    writingGuidelines: '使用第三人称限知视角，语言平实克制。',
    image: [137, 80, 78, 71, 1, 2, 3]
  });
});

it('导出按条目核对文件，回收站缺件、额外文件与会话残留分开列出，自动包跳过未关联项', async () => {
  const { app, work, rootDir } = await source();
  const workId = work.id;
  const file = ok(app.executeAuthor({ method: 'listEntries', input: { workId } })).find(item => item.kind === 'file')!;
  const dir = join(rootDir, 'works', workId, 'files', file.id);
  await rm(join(dir, file.fileName!));
  await writeFile(join(dir, '改名.png'), 'abc');
  const lost = join(rootDir, 'sessions', workId, 'attachments', 'deleted', 'attachment');
  await mkdir(lost, { recursive: true });
  await writeFile(join(lost, '遗留.txt'), 'text');
  ok(app.executeAuthor({ method: 'trashEntries', input: { commandId: randomUUID(), workId, entryIds: [file.id] } }));
  const path = await exportPackage(app, workId);
  const preview = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(preview.inventory).toMatchObject({
    missing: [{ name: '城门.png', trashed: true }],
    unlinked: [],
    damaged: []
  });
  const inventory = ok(await app.execute({ method: 'inspectWorkFiles', input: { workId } }));
  expect(inventory.unlinked).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: '改名.png', size: 3 }),
      expect.objectContaining({ name: '遗留.txt', size: 4 })
    ])
  );
  const dest = await temp();
  const target = await open(dest);
  ok(await importPackage(target, path));
  expect(existsSync(join(dest, 'works', workId, 'files', file.id, '改名.png'))).toBe(false);
  expect(existsSync(join(dest, 'works', workId, 'history', 'attachments', 'deleted'))).toBe(false);
  expect(await readFile(join(lost, '遗留.txt'), 'utf8')).toBe('text');
});

it('会话历史随作品包压缩保存：导出结果写明会话数，导入后历史逐字节一致', async () => {
  const { rootDir, app, work } = await source();
  const path = join(await temp(), '长夜行.chaptale');
  const exportToPath = async () =>
    ok(await app.execute({ method: 'exportWorkPackage', input: { workId: work.id, path } }));
  expect(await exportToPath()).toMatchObject({ sessions: 0, inventory: { missing: [], damaged: [], unlinked: [] } });

  // 本机会话与上次恢复的只读历史都随包带走。会话里的图片按 base64 保存，压不动，压缩流因此分成多段。
  const lines = Array.from({ length: 80_000 }, (_, index) =>
    JSON.stringify({
      type: 'message',
      id: `m${index}`,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `第 ${index} 段：沈霽在城门外等候，顾长风迟迟未到。` }]
      }
    })
  );
  const image = JSON.stringify({
    type: 'message',
    id: 'image',
    message: {
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: randomBytes(9 << 20).toString('base64') }]
    }
  });
  const live = Buffer.from(`${[...lines, image].join('\n')}\n`);
  const archived = Buffer.from(`${lines.slice(0, 100).join('\n')}\n`);
  await mkdir(join(rootDir, 'sessions', work.id), { recursive: true });
  await writeFile(join(rootDir, 'sessions', work.id, 'live.jsonl'), live);
  await mkdir(join(rootDir, 'works', work.id, 'history'), { recursive: true });
  await writeFile(join(rootDir, 'works', work.id, 'history', 'archived.jsonl'), archived);
  // 再次导出到同一位置，替换刚才的作品包。
  expect(await exportToPath()).toMatchObject({ sessions: 2 });
  expect(packageSegments(path)).toBeGreaterThan(1);
  expect(statSync(path).size).toBeLessThan(live.length / 2);

  const targetDir = await temp();
  const target = await open(targetDir);
  expect(ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }))).toMatchObject({
    work: { id: work.id, title: '长夜行' },
    summary: { manuscripts: 1, resources: 1, images: 1 }
  });
  ok(await importPackage(target, path));
  expect(await contents(target, work.id)).toEqual(await contents(app, work.id));
  const history = join(targetDir, 'works', work.id, 'history');
  expect((await readFile(join(history, 'live.jsonl'))).equals(live)).toBe(true);
  expect((await readFile(join(history, 'archived.jsonl'))).equals(archived)).toBe(true);
});

it('导出在后台压缩：期间作者继续改稿照常保存，包里是开始导出时的内容', async () => {
  const { rootDir, app, work, save } = await source();
  // 压不动的大照片让压缩持续一段时间。
  const photo = join(rootDir, '城楼.png');
  await writeFile(photo, Buffer.concat([Buffer.from([137, 80, 78, 71]), randomBytes(8 << 20)]));
  ok(
    await app.execute({
      method: 'addFiles',
      input: { commandId: randomUUID(), workId: work.id, parentId: null, paths: [photo] }
    })
  );
  const path = join(await temp(), '长夜行.chaptale');
  let done = false;
  const exported = app
    .execute({ method: 'exportWorkPackage', input: { workId: work.id, path } })
    .finally(() => (done = true));
  await new Promise(resolve => setImmediate(resolve));
  expect(done).toBe(false);
  save('雨停了。');
  expect(ok(await exported)).toMatchObject({
    sessions: 0,
    inventory: { missing: [], damaged: [], unlinked: [] },
    skipped: 0,
    work: { id: work.id }
  });

  const target = await open(await temp());
  ok(await importPackage(target, path));
  expect((await contents(target, work.id)).text).toBe('夜里下着雨。');
  expect((await contents(app, work.id)).text).toBe('雨停了。');
});

it('v0.2.0 导出的未压缩作品包照常导入：包信息、正文、附件、技能与会话历史完整', async () => {
  const { rootDir, app, work } = await source();
  await mkdir(join(rootDir, 'sessions', work.id), { recursive: true });
  await writeFile(join(rootDir, 'sessions', work.id, '雨夜.jsonl'), '{"type":"session"}\n');
  await mkdir(join(rootDir, 'works', work.id, 'skills', '润色'), { recursive: true });
  await writeFile(join(rootDir, 'works', work.id, 'skills', '润色', 'SKILL.md'), '保留原意。');
  const path = await exportPackage(app, work.id);
  await toPlainPackage(path);

  const targetDir = await temp();
  const target = await open(targetDir);
  expect(ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }))).toMatchObject({
    work: { id: work.id, title: '长夜行' },
    existingTitle: null,
    summary: { manuscripts: 1, resources: 1, images: 1 }
  });
  ok(await importPackage(target, path));
  expect(await contents(target, work.id)).toEqual(await contents(app, work.id));
  const dir = join(targetDir, 'works', work.id);
  expect(await readFile(join(dir, 'history', '雨夜.jsonl'), 'utf8')).toBe('{"type":"session"}\n');
  expect(await readFile(join(dir, 'skills', '润色', 'SKILL.md'), 'utf8')).toBe('保留原意。');
});

it('导入为副本得到新作品；覆盖时换成包内内容，只保留最新一份导入前快照', async () => {
  const { rootDir, app, work, chapter, save } = await source();
  const path = await exportPackage(app, work.id);
  save('导出后又改过。');
  expect(ok(await app.execute({ method: 'inspectWorkPackage', input: { path } })).existingTitle).toBe(work.title);

  const copy = ok(await importPackage(app, path, 'copy')).work;
  expect(copy.id).not.toBe(work.id);
  expect(copy.title).toBe('长夜行（副本）');
  expect((await contents(app, copy.id)).text).toBe('夜里下着雨。');
  expect((await contents(app, work.id)).text).toBe('导出后又改过。');

  expect(ok(await importPackage(app, path, 'overwrite')).files).toEqual([]);
  expect((await contents(app, work.id)).text).toBe('夜里下着雨。');
  const [first] = ok(await app.execute({ method: 'listWorkSnapshots', input: {} }));
  expect(first).toMatchObject({ workId: work.id });
  const snapshot = new Database(join(rootDir, 'works', `${work.id}.before-import-${first!.createdAt}`, 'work.sqlite'), {
    readonly: true
  });
  expect(snapshot.prepare('SELECT content FROM entries WHERE id = ?').pluck().get(chapter.id)).toBe('导出后又改过。');
  snapshot.close();

  save('再改一次。');
  await new Promise(resolve => setTimeout(resolve, 2));
  const second = ok(await importPackage(app, path, 'overwrite'));
  expect(second.files).toEqual([join(rootDir, 'works', `${work.id}.before-import-${first!.createdAt}`)]);
  const snapshots = ok(await app.execute({ method: 'listWorkSnapshots', input: {} }));
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]!.createdAt).toBeGreaterThan(first!.createdAt);
});

it('确认覆盖甲后同一路径换成乙的包，两部作品的原稿、草稿和待审修改保持原样', async () => {
  const app = await open(await temp());
  const create = (title: string) =>
    ok(app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title, kind: 'novel' } }));
  const a = create('甲');
  const b = create('乙');
  const path = await exportPackage(app, a.id);
  const first = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(first.work.id).toBe(a.id);
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId: b.id, path } }));

  // 两份包里都是空作品。若导入误动任何一部，都会丢失导出后才写的章节。
  const originals = [a, b].map(({ id: workId, title }) => {
    const chapter = ok(
      app.executeAuthor({
        method: 'createEntry',
        input: {
          commandId: randomUUID(),
          workId,
          parentId: null,
          section: 'manuscript',
          kind: 'document',
          title: `${title}章`,
          format: 'txt',
          content: `${title}的原稿`
        }
      })
    );
    const input = { workId, documentId: chapter.id };
    const base = { ...input, expectedRevisionId: chapter.revisionId, title: chapter.title, format: 'txt' as const };
    const change = ok(
      app.executeAgent(
        { sessionId: randomUUID(), mode: 'review' },
        {
          method: 'writeDocument',
          input: { ...base, commandId: randomUUID(), content: `${title}的待审修改` }
        }
      )
    );
    if (change.kind !== 'pending') throw new Error('预期生成待接受修改');
    const draft = ok(
      app.executeAuthor({
        method: 'writeDraft',
        input: { ...base, draftId: randomUUID(), expectedDraftVersion: null, content: `${title}的草稿` }
      })
    );
    return { input, title, draft, pending: change.change };
  });
  const input = { commandId: randomUUID(), path, source: first.source, mode: 'overwrite' as const };
  expect(await app.execute({ method: 'importWorkPackage', input })).toMatchObject({
    ok: false,
    error: { code: 'work-package-changed' }
  });
  for (const { input: document, title, draft, pending } of originals) {
    expect(ok(app.executeAuthor({ method: 'readDocument', input: document })).content).toBe(`${title}的原稿`);
    expect(ok(app.executeAuthor({ method: 'readDraftState', input: document }))).toEqual(draft);
    expect(
      ok(app.executeAuthor({ method: 'listPendingChanges', input: { workId: document.workId, sessionId: null } }))
    ).toEqual([pending]);
  }
  expect(ok(await app.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
});

it('同一 ID、同一标题的包在确认期间重新导出，也需要重新确认', async () => {
  const { app, work, save } = await source();
  const path = await exportPackage(app, work.id);
  const preview = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  save('新版作品包里的正文。');
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId: work.id, path } }));
  save('导出后的本机正文。');
  expect(preview.work.id).toBe(work.id);
  const input = { commandId: randomUUID(), path, source: preview.source, mode: 'overwrite' as const };
  expect(await app.execute({ method: 'importWorkPackage', input })).toMatchObject({
    ok: false,
    error: { code: 'work-package-changed' }
  });
  expect((await contents(app, work.id)).text).toBe('导出后的本机正文。');
  expect(ok(await app.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
});

it('导入已核对预览，实际展开前路径被替换时，丢弃展开目录并重新确认', async () => {
  const { app, work } = await source();
  const path = await exportPackage(app, work.id);
  const other = ok(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '另一部', kind: 'novel' } })
  );
  const replacement = await exportPackage(app, other.id);
  const rootDir = await temp();
  const storage = await openCreationStorage({ rootDir });
  const target = new CreationApplication(storage);
  cleanup.push(async () => target.close());
  const preview = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  // 在实际展开的入口换掉文件，仍由真实仓储读取并解压。
  const stage = storage.stageWorkPackage.bind(storage);
  storage.stageWorkPackage = async (file, id) => {
    await copyFile(replacement, file);
    return stage(file, id);
  };
  const input = { commandId: randomUUID(), path, source: preview.source, mode: 'add' as const };
  expect(await target.execute({ method: 'importWorkPackage', input })).toMatchObject({
    ok: false,
    error: { code: 'work-package-changed' }
  });
  expect(ok(target.executeAuthor({ method: 'listWorks', input: {} }))).toEqual([]);
  expect(readdirSync(join(rootDir, 'works'))).toEqual([]);
});

it('同一导入命令在来源被替换后仍返回原回执，新的决定要用新命令', async () => {
  const { app, work, save } = await source();
  const path = await exportPackage(app, work.id);
  const target = await open(await temp());
  const preview = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  const input = { commandId: randomUUID(), path, source: preview.source, mode: 'add' as const };
  const first = ok(await target.execute({ method: 'importWorkPackage', input }));
  save('另一版');
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId: work.id, path } }));
  expect(ok(await target.execute({ method: 'importWorkPackage', input }))).toEqual(first);
  const next = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(
    await target.execute({ method: 'importWorkPackage', input: { ...input, source: next.source, mode: 'overwrite' } })
  ).toMatchObject({ ok: false, error: { message: '同一命令不能用于不同操作或参数' } });
  expect((await contents(target, work.id)).text).toBe('夜里下着雨。');
});

it('两次预览都准备新增同一作品时，后到的请求必须重新确认，得到许可才能覆盖', async () => {
  const { app, work, save } = await source();
  const first = await exportPackage(app, work.id);
  save('雨停了。');
  const second = await exportPackage(app, work.id);

  const target = await open(await temp());
  const imports = await Promise.all([importPackage(target, first), importPackage(target, second)]);
  expect(imports[0]).toMatchObject({ ok: true });
  expect(imports[1]).toMatchObject({ ok: false, error: { code: 'work-package-changed' } });
  expect((await contents(target, work.id)).text).toBe('夜里下着雨。');
  expect(ok(await target.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
  ok(await importPackage(target, second, 'overwrite'));
  expect((await contents(target, work.id)).text).toBe('雨停了。');
  ok(await target.execute({ method: 'restoreWorkSnapshot', input: { commandId: randomUUID(), workId: work.id } }));
  expect((await contents(target, work.id)).text).toBe('夜里下着雨。');
});

it('覆盖导入拒绝该作品全部待审修改；本机草稿保留，按原基线保存时报修订冲突', async () => {
  const fixture = await application();
  const { work, document } = fixture;
  const path = await exportPackage(fixture.app, work.id);
  fixture.propose('Agent 的修改。');
  fixture.save('导出后又改过。');
  const edited = fixture.read();
  const draft = {
    workId: work.id,
    documentId: document.id,
    expectedRevisionId: edited.revisionId,
    draftId: randomUUID(),
    expectedDraftVersion: null,
    title: document.title,
    format: 'txt' as const,
    content: '未保存的草稿'
  };
  value(fixture.app.executeAuthor({ method: 'writeDraft', input: draft }));

  ok(await importPackage(fixture.app, path, 'overwrite'));
  expect(
    value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: work.id, sessionId: null } }))
  ).toEqual([]);
  expect(fixture.read().content).toBe('将军守城。\n公主远行。');
  expect(
    value(fixture.app.executeAuthor({ method: 'readDraftState', input: { workId: work.id, documentId: document.id } }))
  ).toMatchObject({ draft: { content: '未保存的草稿', expectedRevisionId: edited.revisionId } });
  expect(
    fixture.app.executeAuthor({
      method: 'saveDocument',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        documentId: document.id,
        expectedRevisionId: edited.revisionId,
        title: document.title,
        format: 'txt',
        content: '未保存的草稿'
      }
    })
  ).toMatchObject({ ok: false, error: { code: 'revision-conflict' } });
});

it('换回导入前快照：恢复内容与作品信息，换下的目录交给平台，快照不再列出', async () => {
  const { rootDir, app, work, save } = await source();
  const path = await exportPackage(app, work.id);
  const packaged = new Database(path);
  packaged.prepare('UPDATE package_meta SET work = ?').run(JSON.stringify({ ...work, title: '包里的名字' }));
  packaged.close();
  save('覆盖前的内容。');
  expect(ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }))).toMatchObject({
    work: { title: '包里的名字' },
    existingTitle: '长夜行'
  });
  ok(await importPackage(app, path, 'overwrite'));
  expect(ok(app.executeAuthor({ method: 'listWorks', input: {} }))[0]!.title).toBe('包里的名字');

  const restored = ok(
    await app.execute({ method: 'restoreWorkSnapshot', input: { commandId: randomUUID(), workId: work.id } })
  );
  expect(restored.work.title).toBe('长夜行');
  expect(restored.files).toHaveLength(1);
  expect(restored.files[0]).toMatch(new RegExp(`${work.id}\\.replaced-\\d+$`));
  expect(existsSync(restored.files[0]!)).toBe(true);
  expect(ok(app.executeAuthor({ method: 'listWorks', input: {} }))[0]!.title).toBe('长夜行');
  expect(await contents(app, work.id)).toMatchObject({ text: '覆盖前的内容。', image: [137, 80, 78, 71, 1, 2, 3] });
  expect(ok(await app.execute({ method: 'listWorkSnapshots', input: {} }))).toEqual([]);
  expect(existsSync(join(rootDir, 'works', work.id, 'work.json'))).toBe(false);
  expect(
    await app.execute({ method: 'restoreWorkSnapshot', input: { commandId: randomUUID(), workId: work.id } })
  ).toMatchObject({ ok: false, error: { message: '这部作品没有导入前的内容' } });
});

it('覆盖导入在作品库提交失败时换回原目录，不留快照与展开目录', async () => {
  const { rootDir, app, work } = await source();
  const path = await exportPackage(app, work.id);
  const before = await contents(app, work.id);
  const library = new Database(join(rootDir, 'library.sqlite'));
  library.exec(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, '注入的提交失败'); END"
  );
  library.close();

  expect(await importPackage(app, path, 'overwrite')).toMatchObject({
    ok: false,
    error: { message: '注入的提交失败' }
  });
  expect(workDirs(rootDir, work.id)).toEqual([work.id]);
  expect(await contents(app, work.id)).toEqual(before);

  expect(await importPackage(app, path, 'copy')).toMatchObject({ ok: false, error: { message: '注入的提交失败' } });
  expect(readdirSync(join(rootDir, 'works'))).toEqual([work.id]);
  expect(ok(app.executeAuthor({ method: 'listWorks', input: {} })).map(item => item.id)).toEqual([work.id]);
});

it('永久删除作品时导入前快照一并交给平台', async () => {
  const { rootDir, app, work } = await source();
  const path = await exportPackage(app, work.id);
  ok(await importPackage(app, path, 'overwrite'));
  ok(app.executeAuthor({ method: 'trashWork', input: { commandId: randomUUID(), workId: work.id } }));
  const purged = ok(app.executeAuthor({ method: 'purgeWork', input: { commandId: randomUUID(), workId: work.id } }));
  expect(purged.files.map(file => file.slice(join(rootDir, 'works').length + 1)).sort()).toEqual(
    workDirs(rootDir, work.id)
  );
  expect(purged.files).toHaveLength(2);
});

it('另存副本时恢复作品技能、引用资料和停用设置，已移除的技能留在原设备', async () => {
  const { rootDir, app, work } = await source();
  const skills = join(rootDir, 'works', work.id, 'skills');
  await mkdir(join(skills, '润色', 'references'), { recursive: true });
  await writeFile(join(skills, '润色', 'SKILL.md'), '保留原意。');
  await writeFile(join(skills, '润色', 'references', '例子.txt'), '改前与改后');
  const disabled = JSON.stringify({ disabled: ['润色'] });
  await writeFile(join(skills, '.disabled.json'), disabled);
  await mkdir(join(skills, '.trash'));
  await writeFile(join(skills, '.trash', '旧技能'), '已删除');
  const targetDir = await temp();
  const target = await open(targetDir);
  const copy = ok(await importPackage(target, await exportPackage(app, work.id), 'copy'));
  const restored = join(targetDir, 'works', copy.work.id, 'skills');
  expect(await readFile(join(restored, '润色', 'SKILL.md'), 'utf8')).toBe('保留原意。');
  expect(await readFile(join(restored, '润色', 'references', '例子.txt'), 'utf8')).toBe('改前与改后');
  expect(await readFile(join(restored, '.disabled.json'), 'utf8')).toBe(disabled);
  expect(existsSync(join(restored, '.trash'))).toBe(false);
});

it('包内技能路径越过技能目录时不覆盖原作品', async () => {
  const { app, work } = await source();
  const before = await contents(app, work.id);
  const path = await exportPackage(app, work.id);
  await editPackageContent(path, content =>
    content.prepare('INSERT INTO package_skills VALUES (?, ?)').run('../work.sqlite', Buffer.from('损坏内容'))
  );
  expect(await importPackage(app, path, 'overwrite')).toMatchObject({
    ok: false,
    error: { message: '作品包内容无效：技能路径不合法' }
  });
  expect(await contents(app, work.id)).toEqual(before);
});

it('非作品包、旧格式与版本更新的作品包拒绝导入，作品库不变', async () => {
  const { app, work } = await source();
  const dir = await temp();
  const text = join(dir, '笔记.chaptale');
  await writeFile(text, '不是数据库');
  expect(await app.execute({ method: 'inspectWorkPackage', input: { path: text } })).toMatchObject({
    ok: false,
    error: { message: '所选文件不是 Chaptale 作品包' }
  });
  const path = await exportPackage(app, work.id);
  const preview = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  const database = new Database(path);
  database.pragma('user_version = 9');
  database.close();
  const target = await open(await temp());
  const apply = (file: string) =>
    target.execute({
      method: 'importWorkPackage',
      input: {
        commandId: randomUUID(),
        path: file,
        mode: 'add',
        source: preview.source
      }
    });
  expect(await apply(path)).toMatchObject({
    ok: false,
    error: { message: '作品包由更新版本的 Chaptale 导出，请升级应用后导入' }
  });
  const old = await exportPackage(app, work.id);
  const outdated = new Database(old);
  outdated.exec('UPDATE package_meta SET format = 1');
  outdated.close();
  expect(await apply(old)).toMatchObject({
    ok: false,
    error: { message: '作品包由旧版本的 Chaptale 导出，请用当前版本重新导出' }
  });
  const later = await exportPackage(app, work.id);
  const newer = new Database(later);
  newer.exec('UPDATE package_meta SET format = 6');
  newer.close();
  expect(await target.execute({ method: 'inspectWorkPackage', input: { path: later } })).toMatchObject({
    ok: false,
    error: { message: '作品包由更新版本的 Chaptale 导出，请升级应用后导入' }
  });
  expect(ok(target.executeAuthor({ method: 'listWorks', input: {} }))).toEqual([]);
});

it('作品包里的文件路径指向条目目录之外时拒绝导入，不写出任何文件', async () => {
  const { app, work } = await source();
  const path = await exportPackage(app, work.id);
  await editPackageContent(path, content =>
    content.prepare('UPDATE package_files SET fileName = ?').run('../../../逃逸.txt')
  );
  const rootDir = await temp();
  const target = await open(rootDir);
  expect(await importPackage(target, path)).toMatchObject({
    ok: false,
    error: { message: '作品包内容无效：文件路径不合法' }
  });
  expect(readdirSync(join(rootDir, 'works'))).toEqual([]);
  expect(existsSync(join(rootDir, '逃逸.txt'))).toBe(false);
  expect(ok(target.executeAuthor({ method: 'listWorks', input: {} }))).toEqual([]);
});

it('作品包的压缩内容被截断或改动时拒绝导入，不留展开目录', async () => {
  const { rootDir: sourceDir, app, work } = await source();
  // 照片压不动，在压缩流里原样保存：改动其中一个字节解压照常完成，靠校验和发现。
  const photo = join(sourceDir, '城楼.png');
  await writeFile(photo, Buffer.concat([Buffer.from([137, 80, 78, 71]), randomBytes(1 << 20)]));
  ok(
    await app.execute({
      method: 'addFiles',
      input: { commandId: randomUUID(), workId: work.id, parentId: null, paths: [photo] }
    })
  );
  const rootDir = await temp();
  const target = await open(rootDir);
  // 没下载完整的包缺了结尾；磁盘上写坏的包有字节被改。
  const damages = [
    (data: Buffer) => data.subarray(0, data.length - 16),
    (data: Buffer) => {
      const copy = Buffer.from(data);
      copy[copy.length >> 1] ^= 0xff;
      return copy;
    }
  ];
  for (const damage of damages) {
    const path = await exportPackage(app, work.id);
    damagePackage(path, damage);
    expect(await importPackage(target, path)).toMatchObject({ ok: false, error: { message: '作品包内容已损坏' } });
    expect(readdirSync(join(rootDir, 'works'))).toEqual([]);
  }
  expect(ok(target.executeAuthor({ method: 'listWorks', input: {} }))).toEqual([]);
});

it('作品包元数据中的作品 ID 越界或缺少字段时在文件操作前拒绝，相邻目录原样保留', async () => {
  const { app, work } = await source();
  const rootDir = await temp();
  const target = await open(rootDir);
  const adjacent = join(rootDir, 'escaped.importing');
  await mkdir(adjacent);
  await writeFile(join(adjacent, 'keep.txt'), '原样保留');

  for (const broken of [
    JSON.stringify({ ...work, id: '../escaped' }),
    JSON.stringify({ ...work, id: 'a/b' }),
    JSON.stringify({ ...work, kind: 'unknown' }),
    'not-json'
  ]) {
    const path = await exportPackage(app, work.id);
    const preview = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
    const database = new Database(path);
    database.prepare('UPDATE package_meta SET work = ?').run(broken);
    database.close();
    expect(await target.execute({ method: 'inspectWorkPackage', input: { path } })).toMatchObject({ ok: false });
    expect(
      await target.execute({
        method: 'importWorkPackage',
        input: {
          commandId: randomUUID(),
          path,
          mode: 'add',
          source: preview.source
        }
      })
    ).toMatchObject({ ok: false });
  }
  expect(await readFile(join(adjacent, 'keep.txt'), 'utf8')).toBe('原样保留');
  expect(readdirSync(join(rootDir, 'works'))).toEqual([]);
});

it('覆盖导出时选中的文件已被移走，原包保持不变，放回文件后可重试', async () => {
  const { app, work, rootDir } = await source();
  const workId = work.id;
  const path = await exportPackage(app, workId);
  const original = await readFile(path);
  const sketch = join(rootDir, 'works', workId, 'files', '草图.txt');
  const moved = join(rootDir, '草图.txt');
  await writeFile(sketch, '城门外的渡口');
  const plan = ok(await app.execute({ method: 'inspectWorkFiles', input: { workId } }));
  const include = plan.unlinked.map(file => file.key);
  const overwrite = () => app.execute({ method: 'exportWorkPackage', input: { workId, path, include } });

  await rename(sketch, moved);
  expect(await overwrite()).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining('选中的未关联文件已变化') }
  });
  expect((await readFile(path)).equals(original)).toBe(true);

  await rename(moved, sketch);
  ok(await overwrite());
  const updated = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(updated.inventory.unlinked).toMatchObject([{ name: '草图.txt' }]);
});

it('手动导出不触碰目标旁的同名占位文件，并发导出互不干扰', async () => {
  const { app, work } = await source();
  const dir = await temp();
  const target = join(dir, '长夜行.chaptale');
  await writeFile(`${target}.content`, '作者自己的 content 文件');
  await writeFile(`${target}.partial`, '作者自己的 partial 文件');

  const results = await Promise.all([
    app.execute({ method: 'exportWorkPackage', input: { workId: work.id, path: target } }),
    app.execute({ method: 'exportWorkPackage', input: { workId: work.id, path: target } })
  ]);
  for (const result of results) expect(result).toMatchObject({ ok: true });
  expect(await readFile(`${target}.content`, 'utf8')).toBe('作者自己的 content 文件');
  expect(await readFile(`${target}.partial`, 'utf8')).toBe('作者自己的 partial 文件');
  expect(readdirSync(dir).filter(name => name.startsWith('.chaptale-export-'))).toEqual([]);
});

it('单作品按 ID 查询与导出只读取目标作品，不打开作品库中其他作品的数据库', async () => {
  const rootDir = await temp();
  const storage = await openCreationStorage({ rootDir });
  const app = new CreationApplication(storage);
  cleanup.push(async () => app.close());

  const author = <T>(method: string, input: object) =>
    ok(app.executeAuthor({ method, input: { commandId: randomUUID(), ...input } } as never) as CreationResult<T>);
  const workA = author<Work>('createWork', { title: '甲部', kind: 'novel' });
  const workB = author<Work>('createWork', { title: '乙部', kind: 'novel' });
  const workC = author<Work>('createWork', { title: '丙部', kind: 'novel' });
  const chapterA = author<Entry>('createEntry', {
    workId: workA.id,
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: '甲章',
    format: 'txt',
    content: '甲内容'
  });
  author<Entry>('createEntry', {
    workId: workB.id,
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: '乙章',
    format: 'txt',
    content: '乙内容'
  });
  author<Entry>('createEntry', {
    workId: workC.id,
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: '丙章',
    format: 'txt',
    content: '丙内容'
  });

  // getWork 语义与 listWorks().find 一致，且回收站作品返回 undefined。
  const listedA = storage.library.listWorks().find(item => item.id === workA.id);
  expect(storage.library.getWork(workA.id)).toEqual(listedA);
  expect(listedA?.updatedAt).toBe(chapterA.updatedAt);

  // 将非目标作品 B 移入回收站后，getWork(B) 返回 undefined。
  author('trashWork', { workId: workB.id });
  expect(storage.library.getWork(workB.id)).toBeUndefined();

  // 破坏未导出作品 C 的 work.sqlite：若导出 A 仍扫描整库（listWorks），打开 C 会立刻报错。
  storage.releaseWork(workC.id);
  await writeFile(join(rootDir, 'works', workC.id, 'work.sqlite'), 'corrupted-sqlite-header');

  const out = join(await temp(), '甲部.chaptale');
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId: workA.id, path: out } }));
  const inspected = ok(await app.execute({ method: 'inspectWorkPackage', input: { path: out } }));
  expect(inspected.work).toMatchObject({ id: workA.id, title: workA.title, kind: workA.kind });
});

it('旧版作品包没有清单也能列出未关联文件，默认导入跳过原有残留', async () => {
  const { app, work } = await source();
  const path = await exportPackage(app, work.id);
  await editPackageContent(path, db =>
    db.prepare('INSERT INTO package_files VALUES (?,?,?)').run('extra', '遗留.txt', Buffer.from('额外'))
  );
  const dir = await temp();
  const target = await open(dir);
  const info = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(info.inventory.unlinked).toMatchObject([{ kind: 'resource', name: '遗留.txt' }]);
  ok(await importPackage(target, path));
  expect(existsSync(join(dir, 'works', work.id, 'files', 'extra'))).toBe(false);
});

it('同名未关联文件由作者分别选择，导入后成为普通资料；未选的包内文件和本机文件留在原处', async () => {
  const { app, rootDir, work } = await source();
  const workId = work.id;
  const dir = join(rootDir, 'works', workId, 'files', 'extra');
  const att = join(rootDir, 'sessions', workId, 'attachments', 's', 'a');
  for (const folder of [dir, att]) await mkdir(folder, { recursive: true });
  await writeFile(join(dir, '草图.png'), '图一');
  await writeFile(join(att, '草图.png'), '图二');
  await writeFile(join(att, '不选.txt'), 'x');
  const plan = ok(await app.execute({ method: 'inspectWorkFiles', input: { workId } }));
  const include = plan.unlinked.filter(f => f.name === '草图.png').map(f => f.key);
  expect(include).toHaveLength(2);
  const path = join(await temp(), '受选.chaptale');
  ok(await app.execute({ method: 'exportWorkPackage', input: { workId, path, include } }));
  const target = await open(await temp());
  const info = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(info.inventory.unlinked.map(f => f.name)).toEqual(['草图.png', '草图.png']);
  ok(
    await target.execute({
      method: 'importWorkPackage',
      input: {
        commandId: randomUUID(),
        path,
        mode: 'add',
        source: info.source,
        selection: { include, local: [], reuse: [] }
      }
    })
  );
  const entries = ok(target.executeAuthor({ method: 'listEntries', input: { workId } }));
  const root = entries.find(item => item.title === '未关联文件')!;
  const names = [];
  for (const entry of entries.filter(item => item.fileName === '草图.png')) {
    const parent = entries.find(item => item.id === entry.parentId)!;
    expect(parent.parentId).toBe(root.id);
    const location = ok(
      await target.execute({ method: 'locateFile', input: { workId, entryId: entry.id, trashed: false } })
    );
    names.push(parent.title + ':' + (await readFile(location.path, 'utf8')));
  }
  expect(names.sort()).toEqual(['会话附件:图二', '资料文件:图一']);
  expect(ok(await target.execute({ method: 'inspectWorkFiles', input: { workId } })).unlinked).toEqual([]);
  const other = await open(await temp());
  ok(await importPackage(other, path));
  expect(ok(await other.execute({ method: 'inspectWorkFiles', input: { workId } })).unlinked).toEqual([]);
  expect(await readFile(join(att, '不选.txt'), 'utf8')).toBe('x');
});

it('覆盖时沿用同条目同名文件，并把选中的本机未关联文件登记到新资料树，快照可还原原件', async () => {
  const { app, rootDir, work } = await source();
  const workId = work.id;
  const file = ok(app.executeAuthor({ method: 'listEntries', input: { workId } })).find(item => item.kind === 'file')!;
  const dir = join(rootDir, 'works', workId, 'files', file.id);
  const photo = join(dir, file.fileName!);
  await rm(photo);
  const path = await exportPackage(app, workId);
  await writeFile(photo, '原图');
  await writeFile(join(dir, '标注.txt'), '本机内容');
  const info = ok(await app.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(info.reusable).toEqual([info.inventory.missing[0]!.key]);
  expect(info.localUnlinked).toMatchObject([{ name: '标注.txt' }]);
  ok(
    await app.execute({
      method: 'importWorkPackage',
      input: {
        commandId: randomUUID(),
        mode: 'overwrite',
        path,
        source: info.source,
        selection: { include: [], local: info.localUnlinked!.map(f => f.key), reuse: info.reusable! }
      }
    })
  );
  expect(await readFile(photo, 'utf8')).toBe('原图');
  expect(existsSync(join(dir, '标注.txt'))).toBe(false);
  const entry = ok(app.executeAuthor({ method: 'listEntries', input: { workId } })).find(
    item => item.fileName === '标注.txt'
  )!;
  expect(await readFile(join(rootDir, 'works', workId, 'files', entry.id, '标注.txt'), 'utf8')).toBe('本机内容');
  ok(await app.execute({ method: 'restoreWorkSnapshot', input: { workId, commandId: randomUUID() } }));
  expect(await readFile(join(dir, '标注.txt'), 'utf8')).toBe('本机内容');
  const copy = ok(await importPackage(app, path, 'copy')).work;
  expect(
    ok(app.executeAuthor({ method: 'listEntries', input: { workId: copy.id } })).find(item => item.id === file.id)
  ).toMatchObject({ missing: true });
});

it('损坏历史的原文和全部附件保留，正常会话仅归档消息所引用的附件', async () => {
  const { app, rootDir, work } = await source();
  const workId = work.id;
  const root = join(rootDir, 'sessions', workId);
  for (const id of ['broken', 'normal']) {
    const dir = join(root, 'attachments', id, 'a');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '保留.txt'), 'x');
    await writeFile(
      join(root, id + '.jsonl'),
      JSON.stringify({ type: 'session', id }) + '\n' + (id === 'broken' ? '{坏行' : '')
    );
  }
  const path = await exportPackage(app, workId);
  const other = await temp();
  const target = await open(other);
  const info = ok(await target.execute({ method: 'inspectWorkPackage', input: { path } }));
  expect(info.inventory.damaged).toEqual(['broken.jsonl']);
  ok(await importPackage(target, path));
  const history = join(other, 'works', workId, 'history');
  expect(await readFile(join(history, 'broken.jsonl'))).toEqual(await readFile(join(root, 'broken.jsonl')));
  expect(await readFile(join(history, 'attachments', 'broken', 'a', '保留.txt'), 'utf8')).toBe('x');
  expect(existsSync(join(history, 'attachments', 'normal'))).toBe(false);
});

it('会话附件随作品包导出与恢复；本机已有该会话时跳过，格式 4 旧包与越界附件路径处理正确', async () => {
  const { rootDir, app, work } = await source();
  const liveHeader =
    [
      { type: 'session', id: 'sess-live' },
      {
        type: 'message',
        id: 'a',
        parentId: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<attachments>\n<!--[{"id":"att-1","name":"参考图.png"}]-->\n参考图\n</attachments>\n\n参考'
            }
          ]
        }
      },
      { type: 'message', id: 'b', parentId: null, message: { role: 'user', content: '另一条分支' } }
    ]
      .map(line => JSON.stringify(line))
      .join('\n') + '\n';
  const archivedHeader =
    [
      { type: 'session', id: 'sess-archived' },
      {
        type: 'message',
        message: { role: 'toolResult', details: { generatedImages: [{ attachmentId: 'att-2', fileName: '大纲.txt' }] } }
      }
    ]
      .map(line => JSON.stringify(line))
      .join('\n') + '\n';
  await mkdir(join(rootDir, 'sessions', work.id, 'attachments', 'sess-live', 'att-1'), { recursive: true });
  await writeFile(join(rootDir, 'sessions', work.id, '2026_sess-live.jsonl'), liveHeader);
  await writeFile(
    join(rootDir, 'sessions', work.id, 'attachments', 'sess-live', 'att-1', '参考图.png'),
    Buffer.from([1, 2, 3, 4])
  );
  await mkdir(join(rootDir, 'works', work.id, 'history', 'attachments', 'sess-archived', 'att-2'), { recursive: true });
  await writeFile(join(rootDir, 'works', work.id, 'history', '2025_sess-archived.jsonl'), archivedHeader);
  await writeFile(
    join(rootDir, 'works', work.id, 'history', 'attachments', 'sess-archived', 'att-2', '大纲.txt'),
    '故事大纲'
  );

  const path = await exportPackage(app, work.id);

  // 导入到干净作品库：两份会话与各自附件都恢复到 history/attachments/。
  const targetDir = await temp();
  const target = await open(targetDir);
  ok(await importPackage(target, path));
  expect([
    ...(await readFile(join(targetDir, 'works', work.id, 'history', 'attachments', 'sess-live', 'att-1', '参考图.png')))
  ]).toEqual([1, 2, 3, 4]);
  expect(
    await readFile(
      join(targetDir, 'works', work.id, 'history', 'attachments', 'sess-archived', 'att-2', '大纲.txt'),
      'utf8'
    )
  ).toBe('故事大纲');

  // 本机已有 sess-live 会话文件时，覆盖导入跳过该会话及其附件，只恢复缺席的 sess-archived。
  const sameMachineDir = await temp();
  const sameMachine = await open(sameMachineDir);
  await mkdir(join(sameMachineDir, 'sessions', work.id), { recursive: true });
  await writeFile(join(sameMachineDir, 'sessions', work.id, '2026_sess-live.jsonl'), liveHeader);
  ok(await importPackage(sameMachine, path));
  expect(existsSync(join(sameMachineDir, 'works', work.id, 'history', 'attachments', 'sess-live'))).toBe(false);
  expect(
    await readFile(
      join(sameMachineDir, 'works', work.id, 'history', 'attachments', 'sess-archived', 'att-2', '大纲.txt'),
      'utf8'
    )
  ).toBe('故事大纲');

  // 格式 4 旧作品包（不含 package_session_attachments 表）照常导入。
  const format4Path = await exportPackage(app, work.id);
  await toFormat4Package(format4Path);
  const compatDir = await temp();
  const compat = await open(compatDir);
  ok(await importPackage(compat, format4Path));
  expect(await readFile(join(compatDir, 'works', work.id, 'history', '2026_sess-live.jsonl'), 'utf8')).toBe(liveHeader);

  // 非法会话附件路径在写入前拒绝，不留残留目录。
  const badPath = await exportPackage(app, work.id);
  await editPackageContent(badPath, content =>
    content.prepare('UPDATE package_session_attachments SET fileName = ?').run('../逃逸.png')
  );
  const badDir = await temp();
  const badTarget = await open(badDir);
  expect(await importPackage(badTarget, badPath)).toMatchObject({
    ok: false,
    error: { message: '作品包内容无效：会话附件路径不合法' }
  });
  expect(readdirSync(join(badDir, 'works'))).toEqual([]);
});

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, Entry } from '@chaptale/creation/contracts';

import { openCreationStorage } from '../index.ts';
import { searchWork } from './fixtures/search.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function value<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

async function workspace() {
  const rootDir = await mkdtemp(join(tmpdir(), 'chaptale-files-'));
  const outside = join(rootDir, 'outside');
  await mkdir(outside);
  let app = new CreationApplication(await openCreationStorage({ rootDir }));
  cleanup.push(async () => {
    app.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const work = value(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '长夜行', kind: 'novel' } })
  );
  const source = async (name: string, content: string) => {
    const path = join(outside, name);
    await writeFile(path, content);
    return path;
  };
  const add = async (paths: string[], commandId: string = randomUUID(), parentId: string | null = null) =>
    value(await app.execute({ method: 'addFiles', input: { commandId, workId: work.id, parentId, paths } }));
  const locate = (entry: Entry, trashed = false) =>
    app.execute({ method: 'locateFile', input: { workId: work.id, entryId: entry.id, trashed } });
  const list = () => value(app.executeAuthor({ method: 'listEntries', input: { workId: work.id } }));
  const reopen = async () => {
    app.close();
    app = new CreationApplication(await openCreationStorage({ rootDir }));
  };
  return { rootDir, app: () => app, work, source, add, locate, list, reopen };
}

it('添加时复制文件，原文件移走后条目仍可用，外部修改后读取到最新文件', async () => {
  const { rootDir, work, source, add, locate, list, reopen } = await workspace();
  const original = await source('地图.png', 'v1');
  const report = await add([original]);
  expect(report.failure).toBeNull();
  const [entry] = report.entries;
  expect(entry).toMatchObject({ section: 'resource', kind: 'file', title: '地图.png', fileName: '地图.png' });
  await rm(original);
  await reopen();
  expect(list()).toEqual([entry]);
  const location = value(await locate(entry!));
  expect(location.path).toBe(join(rootDir, 'works', work.id, 'files', entry!.id, '地图.png'));
  expect(await readFile(location.path, 'utf8')).toBe('v1');
  await writeFile(location.path, 'version 2');
  expect(value(await locate(entry!)).size).toBe(9);
});

it('按顺序添加，遇到文件夹停止并返回已完成项；同一命令重试不重复登记也不留下副本', async () => {
  const { rootDir, work, source, add, list } = await workspace();
  const first = await source('设定.pdf', 'pdf');
  const commandId = randomUUID();
  const report = await add([first, join(rootDir, 'outside'), await source('其他.docx', 'doc')], commandId);
  expect(report.entries.map(entry => entry.title)).toEqual(['设定.pdf']);
  expect(report.failure).toEqual({ path: join(rootDir, 'outside'), message: '只能添加文件，不能添加文件夹' });
  const retried = await add([first], commandId);
  expect(retried.entries).toEqual(report.entries);
  expect(list()).toHaveLength(1);
  expect(await readdir(join(rootDir, 'works', work.id, 'files'))).toEqual([report.entries[0]!.id]);
});

it('改名、移动记录修订且文件名不变，检索按名称命中', async () => {
  const { app, work, source, add, locate } = await workspace();
  const [entry] = (await add([await source('lin.png', 'img')])).entries;
  const folder = value(
    app().executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        parentId: null,
        section: 'resource',
        kind: 'directory',
        title: '人物'
      }
    })
  );
  const renamed = value(
    app().executeAuthor({
      method: 'renameEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        entryId: entry!.id,
        expectedRevisionId: entry!.revisionId,
        title: '林晚立绘'
      }
    })
  );
  expect(renamed).toMatchObject({ title: '林晚立绘', fileName: 'lin.png' });
  expect(
    value(app().executeAuthor({ method: 'readRevision', input: { workId: work.id, revisionId: renamed.revisionId } }))
  ).toMatchObject({ parentRevisionId: entry!.revisionId, snapshot: { title: '林晚立绘', content: null } });
  const moved = value(
    app().executeAuthor({
      method: 'moveEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        entryId: entry!.id,
        expectedParentId: null,
        expectedPosition: renamed.position,
        parentId: folder.id,
        beforeEntryId: null
      }
    })
  );
  expect(moved.parentId).toBe(folder.id);
  expect(value(await locate(entry!)).path.endsWith('lin.png')).toBe(true);
  // 文件条目只按名称匹配，没有可返回的段落。
  expect(searchWork(app(), { workId: work.id, query: '立绘' }).hits).toMatchObject([
    { kind: 'entry', entry: { id: entry!.id }, passages: [] }
  ]);
});

it('移入回收站时保留文件，恢复后可用，永久清空时删除文件', async () => {
  const { app, work, source, add, locate } = await workspace();
  const [entry] = (await add([await source('map.png', 'img')])).entries;
  const { path } = value(await locate(entry!));
  const trashed = value(
    app().executeAuthor({
      method: 'trashEntries',
      input: { commandId: randomUUID(), workId: work.id, entryIds: [entry!.id] }
    })
  );
  expect(trashed.map(item => item.id)).toEqual([entry!.id]);
  expect(await locate(entry!)).toMatchObject({ ok: false, error: { message: '条目在回收站中' } });
  // 回收站预览只读回收站中的文件。
  expect(value(await locate(entry!, true)).path).toBe(path);
  expect(existsSync(path)).toBe(true);
  const [batch] = value(app().executeAuthor({ method: 'listTrash', input: { workId: work.id } }));
  value(
    app().executeAuthor({
      method: 'restoreTrash',
      input: { commandId: randomUUID(), workId: work.id, batchId: batch!.id }
    })
  );
  expect(value(await locate(entry!)).path).toBe(path);
  value(
    app().executeAuthor({
      method: 'trashEntries',
      input: { commandId: randomUUID(), workId: work.id, entryIds: [entry!.id] }
    })
  );
  value(
    app().executeAuthor({ method: 'purgeTrash', input: { commandId: randomUUID(), workId: work.id, batchId: null } })
  );
  expect(existsSync(join(path, '..'))).toBe(false);
});

it('封面只能选资料中的图片文件条目，随属性保存', async () => {
  const { app, work, source, add } = await workspace();
  const [image, pdf] = (await add([await source('lin.webp', 'img'), await source('notes.pdf', 'pdf')])).entries;
  const resource = value(
    app().executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        parentId: null,
        section: 'resource',
        kind: 'document',
        title: '林晚',
        format: 'txt',
        content: ''
      }
    })
  );
  const save = (cover: string) =>
    app().executeAuthor({
      method: 'saveDocument',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        documentId: resource.id,
        expectedRevisionId: resource.revisionId,
        title: resource.title,
        format: 'txt',
        content: '',
        attributes: { type: '人物', aliases: [], tags: [], cover }
      }
    });
  expect(save(pdf!.id)).toMatchObject({ ok: false, error: { message: '封面需要选择资料中的图片' } });
  expect(save(resource.id)).toMatchObject({ ok: false, error: { message: '封面需要选择资料中的图片' } });
  value(save(image!.id));
  expect(
    value(app().executeAuthor({ method: 'readDocument', input: { workId: work.id, documentId: resource.id } }))
      .attributes
  ).toEqual({ type: '人物', aliases: [], tags: [], cover: image!.id });
});

async function prepareMarkdownExport({ app, work, rootDir }: Awaited<ReturnType<typeof workspace>>, content: string) {
  const chapter = value(
    app().executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '彩页',
        format: 'markdown',
        content
      }
    })
  );
  const output = join(rootDir, 'export');
  await mkdir(output);
  const exportChapter = async () => {
    const report = value(
      await app().execute({
        method: 'exportFiles',
        input: {
          workId: work.id,
          directory: output,
          target: { kind: 'document', documentId: chapter.id, format: 'markdown' }
        }
      })
    );
    expect(report.failure).toBeNull();
    return readFile(report.paths[0]!, 'utf8');
  };
  return { output, exportChapter };
}

it('导出开始后移入回收站或恢复的插图，从下次导出起生效', async () => {
  const context = await workspace();
  const { app, work, source, add } = context;
  const workId = work.id;
  const [image] = (await add([await source('城门.png', '原图')])).entries;
  const { output, exportChapter } = await prepareMarkdownExport(context, `![城门](entry:${image!.id})`);

  const beforeTrash = exportChapter();
  value(
    app().executeAuthor({ method: 'trashEntries', input: { commandId: randomUUID(), workId, entryIds: [image!.id] } })
  );
  expect(await beforeTrash).toBe('# 彩页\n\n![城门](<彩页/城门.png>)');
  expect(await readFile(join(output, '彩页', '城门.png'), 'utf8')).toBe('原图');

  const [batch] = value(app().executeAuthor({ method: 'listTrash', input: { workId } }));
  const beforeRestore = exportChapter();
  value(
    app().executeAuthor({ method: 'restoreTrash', input: { commandId: randomUUID(), workId, batchId: batch!.id } })
  );
  expect(await beforeRestore).toBe('# 彩页\n\n[插图：城门]');
  expect(existsSync(join(output, '彩页 (2)'))).toBe(false);
  expect(await exportChapter()).toBe('# 彩页\n\n![城门](<彩页 (3)/城门.png>)');
});

it('Markdown 插图按目标盘避让同名和已有编号，每个链接读回原图，同一条目只复制一次', async () => {
  const context = await workspace();
  const paths = await Promise.all(
    ['Cover.png', 'cover (2).png', 'cover.png', 'cover.png'].map(async (name, i) => {
      const directory = join(context.rootDir, `来源${i}`);
      await mkdir(directory);
      const path = join(directory, name);
      await writeFile(path, Buffer.from([i + 1]));
      return path;
    })
  );
  const { entries, failure } = await context.add(paths);
  expect(failure).toBeNull();
  const content = [0, 1, 2, 0, 3, 0].map(i => `![图](entry:${entries[i]!.id})`).join('\n');
  const { output, exportChapter } = await prepareMarkdownExport(context, content);
  const markdown = await exportChapter();
  const links = Array.from(markdown.matchAll(/!\[图\]\(<([^>]+)>\)/g), match => match[1]!);
  const files = await Promise.all(links.map(link => readFile(join(output, link))));
  expect(files).toEqual([1, 2, 3, 1, 4, 1].map(byte => Buffer.from([byte])));
  const folder = join(output, '彩页');
  const folded = existsSync(join(folder, 'COVER.PNG'));
  expect(links).toEqual([
    '彩页/Cover.png',
    '彩页/cover (2).png',
    folded ? '彩页/cover (3).png' : '彩页/cover.png',
    '彩页/Cover.png',
    folded ? '彩页/cover (4).png' : '彩页/cover (3).png',
    '彩页/Cover.png'
  ]);
  expect(await readdir(folder)).toHaveLength(4);
});

it('导出 Markdown 时插图图片复制到同名文件夹并改为相对路径，TXT 输出插图说明', async () => {
  const context = await workspace();
  const { app, work, source, add } = context;
  const [image] = (await add([await source('城门 1.png', 'img')])).entries;
  const content = ['开头。', `![城门](entry:${image!.id})`, '![失效](entry:missing)', '结尾。'].join('\n');
  const { output, exportChapter } = await prepareMarkdownExport(context, content);
  const markdown = await exportChapter();
  expect(markdown).toBe(['# 彩页', '', '开头。', '![城门](<彩页/城门 1.png>)', '[插图：失效]', '结尾。'].join('\n'));
  expect(await readFile(join(output, '彩页', '城门 1.png'), 'utf8')).toBe('img');
  const book = value(
    await app().execute({
      method: 'exportFiles',
      input: { workId: work.id, directory: output, target: { kind: 'book' } }
    })
  );
  expect(await readFile(book.paths[0]!, 'utf8')).toBe(
    ['彩页', '', '开头。', '[插图：城门]', '[插图：失效]', '结尾。'].join('\n')
  );
});

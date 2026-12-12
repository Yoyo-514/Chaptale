import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';

import { CreationApplication } from '@chaptale/creation/application';
import type { CreationResult, ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import { openCreationStorage } from '../index.ts';
import { toPlainPackage } from './fixtures/package.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function value<T>(result: CreationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

const sampleGeneration: ImageGenerationRecordInput = {
  prompt: '雨夜古街上的撑伞白衣剑客，电影光影',
  negativePrompt: '模糊, 水印',
  provider: 'sd-webui',
  model: 'animagine-xl-3.1',
  aspectRatio: '3:4',
  size: '2K',
  params: {
    seed: 424242,
    steps: 28,
    cfgScale: 6.5,
    samplerName: 'DPM++ 2M Karras',
    denoisingStrength: 0.6,
    profileId: 'local-sd',
    profileName: '本机 SD'
  },
  references: [
    { kind: 'entry', label: '林晚人设图.png', entryId: 'ref-entry-1' },
    { kind: 'local_file', label: '构图草图.png' }
  ],
  source: 'agent',
  sourceSessionId: 'session-123',
  usage: { inputTokens: 120, outputTokens: 0, totalTokens: 120, cost: 0.04 },
  createdAt: 1_760_000_000_000
};

async function workspace() {
  const rootDir = await mkdtemp(join(tmpdir(), 'chaptale-img-gen-'));
  const stagingDir = join(rootDir, 'staging');
  await mkdir(stagingDir);
  let app = new CreationApplication(await openCreationStorage({ rootDir }));
  cleanup.push(async () => {
    app.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const work = value(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '长夜行', kind: 'novel' } })
  );
  const writeSource = async (name: string, bytes: string) => {
    const filePath = join(stagingDir, name);
    await writeFile(filePath, bytes);
    return filePath;
  };
  const reopen = async () => {
    app.close();
    app = new CreationApplication(await openCreationStorage({ rootDir }));
  };
  return { rootDir, stagingDir, app: () => app, work, writeSource, reopen };
}

it('归档生成图原子落盘并保存溯源，支持幂等重试，普通导入图片查询返回 null', async () => {
  const { rootDir, app, work, writeSource, reopen } = await workspace();
  const generatedFile = await writeSource('gen-01.png', 'png-bytes-v1');
  const importedFile = await writeSource('photo.png', 'imported-bytes');

  const commandId = randomUUID();
  const entry = value(
    await app().addGeneratedImageFile({
      commandId,
      workId: work.id,
      parentId: null,
      sourcePath: generatedFile,
      fileName: '林晚立绘.png',
      title: '林晚雨夜立绘',
      imageGeneration: sampleGeneration
    })
  );
  expect(entry).toMatchObject({
    section: 'resource',
    kind: 'file',
    title: '林晚雨夜立绘',
    fileName: '林晚立绘.png'
  });

  // 同一命令重试命中回执：返回同一个条目，不留下多余磁盘副本。
  const retried = value(
    await app().addGeneratedImageFile({
      commandId,
      workId: work.id,
      parentId: null,
      sourcePath: generatedFile,
      fileName: '林晚立绘.png',
      title: '林晚雨夜立绘',
      imageGeneration: sampleGeneration
    })
  );
  expect(retried).toEqual(entry);
  expect(await readdir(join(rootDir, 'works', work.id, 'files'))).toEqual([entry.id]);

  // 删掉源暂存文件并重开库后，文件与溯源元数据均完整保留。
  await rm(generatedFile);
  await reopen();
  const location = value(
    await app().execute({ method: 'locateFile', input: { workId: work.id, entryId: entry.id, trashed: false } })
  );
  expect(await readFile(location.path, 'utf8')).toBe('png-bytes-v1');
  const meta = value(
    app().executeAuthor({ method: 'getImageGeneration', input: { workId: work.id, entryId: entry.id } })
  );
  expect(meta).toEqual({ entryId: entry.id, ...sampleGeneration });

  // 普通 addFiles 导入的图片没有生成溯源记录，返回 null。
  const imported = value(
    await app().execute({
      method: 'addFiles',
      input: { commandId: randomUUID(), workId: work.id, parentId: null, paths: [importedFile] }
    })
  );
  const normalEntry = imported.entries[0]!;
  expect(
    value(app().executeAuthor({ method: 'getImageGeneration', input: { workId: work.id, entryId: normalEntry.id } }))
  ).toBeNull();
});

it('移入回收站时保留生成溯源，恢复后继续可读，永久清空时连同溯源记录与文件一并删除', async () => {
  const { rootDir, app, work, writeSource } = await workspace();
  const sourcePath = await writeSource('scene.webp', 'webp-bytes');
  const entry = value(
    await app().addGeneratedImageFile({
      commandId: randomUUID(),
      workId: work.id,
      parentId: null,
      sourcePath,
      fileName: '古街夜景.webp',
      imageGeneration: { ...sampleGeneration, source: 'manual', sourceSessionId: null }
    })
  );

  // 移入回收站：正常查询报在回收站中，trashed: true 可继续预览溯源。
  value(
    app().executeAuthor({
      method: 'trashEntries',
      input: { commandId: randomUUID(), workId: work.id, entryIds: [entry.id] }
    })
  );
  expect(
    app().executeAuthor({ method: 'getImageGeneration', input: { workId: work.id, entryId: entry.id } })
  ).toMatchObject({ ok: false, error: { message: '条目在回收站中' } });
  expect(
    value(
      app().executeAuthor({
        method: 'getImageGeneration',
        input: { workId: work.id, entryId: entry.id, trashed: true }
      })
    )
  ).toMatchObject({ entryId: entry.id, source: 'manual' });

  // 恢复后再查正常可用。
  const [batch] = value(app().executeAuthor({ method: 'listTrash', input: { workId: work.id } }));
  value(
    app().executeAuthor({
      method: 'restoreTrash',
      input: { commandId: randomUUID(), workId: work.id, batchId: batch!.id }
    })
  );
  expect(
    value(app().executeAuthor({ method: 'getImageGeneration', input: { workId: work.id, entryId: entry.id } }))
  ).toMatchObject({ entryId: entry.id, prompt: sampleGeneration.prompt });

  // 再次删除并永久清空回收站：验证 entries、磁盘目录和 image_generations 全部清除。
  value(
    app().executeAuthor({
      method: 'trashEntries',
      input: { commandId: randomUUID(), workId: work.id, entryIds: [entry.id] }
    })
  );
  value(
    app().executeAuthor({
      method: 'purgeTrash',
      input: { commandId: randomUUID(), workId: work.id, batchId: null }
    })
  );
  expect(existsSync(join(rootDir, 'works', work.id, 'files', entry.id))).toBe(false);
  const database = new Database(join(rootDir, 'works', work.id, 'work.sqlite'), { readonly: true });
  try {
    expect(database.prepare('SELECT * FROM image_generations WHERE entryId = ?').all(entry.id)).toEqual([]);
  } finally {
    database.close();
  }
});

it('导出与重新导入 .chaptale 作品包完整保留生成溯源', async () => {
  const { rootDir, app, work, writeSource } = await workspace();
  const sourcePath = await writeSource('cover.png', 'cover-image-bytes');
  const entry = value(
    await app().addGeneratedImageFile({
      commandId: randomUUID(),
      workId: work.id,
      parentId: null,
      sourcePath,
      fileName: '角色封面.png',
      imageGeneration: sampleGeneration
    })
  );
  const packagePath = join(rootDir, 'export.chaptale');
  value(await app().execute({ method: 'exportWorkPackage', input: { workId: work.id, path: packagePath } }));

  // 另存为新作品导入，验证文件与 image_generations 均完整携带。
  const { source } = value(await app().execute({ method: 'inspectWorkPackage', input: { path: packagePath } }));
  const imported = value(
    await app().execute({
      method: 'importWorkPackage',
      input: { commandId: randomUUID(), path: packagePath, source, mode: 'copy' }
    })
  );
  expect(imported.work.id).not.toBe(work.id);
  const importedMeta = value(
    app().executeAuthor({
      method: 'getImageGeneration',
      input: { workId: imported.work.id, entryId: entry.id }
    })
  );
  expect(importedMeta).toEqual({ entryId: entry.id, ...sampleGeneration });
  const importedLocation = value(
    await app().execute({
      method: 'locateFile',
      input: { workId: imported.work.id, entryId: entry.id, trashed: false }
    })
  );
  expect(await readFile(importedLocation.path, 'utf8')).toBe('cover-image-bytes');
});

it('导入 v0.2.0（格式 3、第 2 版库）旧作品包时自动升至第 3 版，随后可正常归档生成图', async () => {
  const { rootDir, app, work, writeSource } = await workspace();
  const packagePath = join(rootDir, 'v020.chaptale');
  value(await app().execute({ method: 'exportWorkPackage', input: { workId: work.id, path: packagePath } }));
  await toPlainPackage(packagePath);
  // 降回 v0.2.0 的第 2 版结构（无 image_generations 表与 charCount 列）。
  const legacyDb = new Database(packagePath);
  try {
    legacyDb.exec('DROP TABLE image_generations; ALTER TABLE entries DROP COLUMN charCount; PRAGMA user_version = 2');
  } finally {
    legacyDb.close();
  }

  const { source } = value(await app().execute({ method: 'inspectWorkPackage', input: { path: packagePath } }));
  const imported = value(
    await app().execute({
      method: 'importWorkPackage',
      input: { commandId: randomUUID(), path: packagePath, source, mode: 'copy' }
    })
  );
  const sourcePath = await writeSource('after-upgrade.png', 'upgraded-img');
  const archived = value(
    await app().addGeneratedImageFile({
      commandId: randomUUID(),
      workId: imported.work.id,
      parentId: null,
      sourcePath,
      fileName: '升级后生图.png',
      imageGeneration: { ...sampleGeneration, source: 'manual', sourceSessionId: null }
    })
  );
  expect(
    value(
      app().executeAuthor({
        method: 'getImageGeneration',
        input: { workId: imported.work.id, entryId: archived.id }
      })
    )
  ).toMatchObject({ entryId: archived.id, source: 'manual', model: sampleGeneration.model });
});

it('非法文件名或不存在的父目录会拒绝并清理已复制的临时文件，不留孤儿目录', async () => {
  const { rootDir, app, work, writeSource } = await workspace();
  const sourcePath = await writeSource('bad.png', 'bytes');

  expect(
    await app().addGeneratedImageFile({
      commandId: randomUUID(),
      workId: work.id,
      parentId: null,
      sourcePath,
      fileName: '../escape.png',
      imageGeneration: sampleGeneration
    })
  ).toMatchObject({ ok: false, error: { message: '文件名不合法' } });

  expect(
    await app().addGeneratedImageFile({
      commandId: randomUUID(),
      workId: work.id,
      parentId: 'missing-folder',
      sourcePath,
      fileName: 'ok.png',
      imageGeneration: sampleGeneration
    })
  ).toMatchObject({ ok: false });

  const filesDir = join(rootDir, 'works', work.id, 'files');
  expect(existsSync(filesDir) ? await readdir(filesDir) : []).toEqual([]);
});

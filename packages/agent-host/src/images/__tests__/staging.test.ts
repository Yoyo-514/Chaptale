import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import { ImageStagingStore } from '../staging.ts';

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeRecord(prompt: string, createdAt: number): ImageGenerationRecordInput {
  return {
    prompt,
    negativePrompt: null,
    provider: 'openai-images',
    model: 'gpt-image-1',
    aspectRatio: '1:1',
    size: '1K',
    params: { profileId: 'p1', profileName: '测试档案' },
    references: [],
    source: 'manual',
    sourceSessionId: null,
    usage: null,
    createdAt
  };
}

describe('手动生图作品暂存区（ImageStagingStore）', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'chaptale-img-stage-'));
    dirs.push(dir);
    return dir;
  }

  it('按作品持久化保存、重启后可恢复，并支持归档标记、清空未归档与作品级彻底删除', async () => {
    const root = await makeTempDir();
    const store = new ImageStagingStore(root);

    const first = await store.save('work-1', [
      { fileName: 'scene-1.png', mimeType: 'image/png', bytes: pngBytes, generation: makeRecord('夜景', 1000) }
    ]);
    const second = await store.save('work-1', [
      { fileName: 'scene-2.png', mimeType: 'image/png', bytes: pngBytes, generation: makeRecord('雪山', 2000) }
    ]);

    // 重新实例化模拟重启，顺序为最新在前
    const reopened = new ImageStagingStore(root);
    const listed = await reopened.list('work-1');
    expect(listed.map(item => item.generation.prompt)).toEqual(['雪山', '夜景']);

    const located = await reopened.locate('work-1', first[0]!.id);
    expect((await stat(located.path)).isFile()).toBe(true);

    // 标记第一张已归档后清空未归档，仅保留已归档项并删除未归档磁盘目录
    await reopened.markArchived('work-1', first[0]!.id, 'entry-1');
    const removedCount = await reopened.clearUnarchived('work-1');
    expect(removedCount).toBe(1);
    expect((await reopened.list('work-1')).map(item => item.archivedEntryId)).toEqual(['entry-1']);
    await expect(reopened.locate('work-1', second[0]!.id)).rejects.toThrow(/不存在/);

    // 彻底删除作品时一并清理整个作品暂存目录
    await reopened.deleteWork('work-1');
    expect(await reopened.list('work-1')).toEqual([]);
    await expect(stat(join(root, 'work-1'))).rejects.toThrow();
  });

  it('超出单作品滚动上限时自动淘汰最旧记录并删除对应磁盘目录', async () => {
    const root = await makeTempDir();
    const store = new ImageStagingStore(root, 3);

    const ids: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const saved = await store.save('work-cap', [
        {
          fileName: `img-${index}.png`,
          mimeType: 'image/png',
          bytes: pngBytes,
          generation: makeRecord(`提示词 ${index}`, index * 1000)
        }
      ]);
      ids.push(saved[0]!.id);
    }

    const items = await store.list('work-cap');
    expect(items).toHaveLength(3);
    expect(items.map(item => item.id)).toEqual([ids[4], ids[3], ids[2]]);

    // 磁盘上只应剩下 manifest.json 与 3 个最新图片目录
    const entries = await readdir(join(root, 'work-cap'));
    expect(entries.sort()).toEqual(['manifest.json', ids[2]!, ids[3]!, ids[4]!].sort());
  });
});

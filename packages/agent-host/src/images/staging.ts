import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { ImageGenerationRecordInput } from '@chaptale/creation/contracts';

import { sanitizeAttachmentFileName } from '../attachments/store.ts';
import { maxStagedImagesPerWork, type StagedGeneratedImage } from '../protocol/index.ts';

interface WorkStagingManifest {
  version: 1;
  items: StagedGeneratedImage[];
}

export interface StageImageWrite {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  generation: ImageGenerationRecordInput;
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || basename(trimmed) !== trimmed || /[\\/:]/.test(trimmed)) {
    throw new Error(`${label}无效`);
  }
  return trimmed;
}

/**
 * 作品级手动生图本机暂存区（`<rootDir>/<workId>/manifest.json` 与 `<imageId>/<fileName>`）：
 * - 按作品分目录存放，重启后保留，不进入 .chaptale 作品包；
 * - 单作品滚动上限 50 张，超限时按时间淘汰最旧图片并清理对应磁盘目录；
 * - 按作品维度串行化写入，避免并发保存/归档/删除破坏 manifest。
 */
export class ImageStagingStore {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly rootDir: string;
  private readonly cap: number;

  constructor(rootDir: string, cap = maxStagedImagesPerWork) {
    this.rootDir = rootDir;
    this.cap = cap;
  }

  async list(workId: string): Promise<StagedGeneratedImage[]> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    await this.queues.get(safeWorkId);
    const manifest = await this.readManifest(safeWorkId);
    return manifest.items;
  }

  save(workId: string, writes: readonly StageImageWrite[]): Promise<StagedGeneratedImage[]> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    if (writes.length === 0) return Promise.resolve([]);
    return this.enqueue(safeWorkId, async () => {
      const workDir = this.workDir(safeWorkId);
      const manifest = await this.readManifest(safeWorkId);
      const createdDirs: string[] = [];
      const added: StagedGeneratedImage[] = [];

      try {
        for (const item of writes) {
          const id = randomUUID();
          const safeName = sanitizeAttachmentFileName(item.fileName, item.mimeType);
          const itemDir = join(workDir, id);
          await mkdir(itemDir, { recursive: true });
          createdDirs.push(itemDir);
          await writeFile(join(itemDir, safeName), item.bytes);
          added.push({
            id,
            workId: safeWorkId,
            fileName: safeName,
            mimeType: item.mimeType,
            size: item.bytes.byteLength,
            generation: item.generation,
            createdAt: item.generation.createdAt || Date.now()
          });
        }

        const combined = [...added, ...manifest.items];
        const kept = combined.slice(0, this.cap);
        const evicted = combined.slice(this.cap);
        await this.writeManifest(safeWorkId, { version: 1, items: kept });

        await Promise.all(
          evicted.map(item => rm(join(workDir, item.id), { recursive: true, force: true }).catch(() => undefined))
        );
        return added;
      } catch (error) {
        await Promise.all(createdDirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
        throw error;
      }
    });
  }

  async locate(workId: string, imageId: string): Promise<{ item: StagedGeneratedImage; path: string }> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    const safeImageId = assertSafeSegment(imageId, '暂存图片标识');
    await this.queues.get(safeWorkId);
    const manifest = await this.readManifest(safeWorkId);
    const item = manifest.items.find(candidate => candidate.id === safeImageId);
    if (!item) throw new Error('暂存图片不存在或已被清理');
    const filePath = join(this.workDir(safeWorkId), safeImageId, item.fileName);
    const info = await stat(filePath).catch(() => null);
    if (!info || !info.isFile()) throw new Error('暂存图片文件不存在或已被移除');
    return { item, path: filePath };
  }

  markArchived(workId: string, imageId: string, entryId: string): Promise<StagedGeneratedImage | null> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    const safeImageId = assertSafeSegment(imageId, '暂存图片标识');
    return this.enqueue(safeWorkId, async () => {
      const manifest = await this.readManifest(safeWorkId);
      const index = manifest.items.findIndex(item => item.id === safeImageId);
      if (index === -1) return null;
      const updated: StagedGeneratedImage = { ...manifest.items[index]!, archivedEntryId: entryId };
      manifest.items[index] = updated;
      await this.writeManifest(safeWorkId, manifest);
      return updated;
    });
  }

  remove(workId: string, imageId: string): Promise<boolean> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    const safeImageId = assertSafeSegment(imageId, '暂存图片标识');
    return this.enqueue(safeWorkId, async () => {
      const manifest = await this.readManifest(safeWorkId);
      const next = manifest.items.filter(item => item.id !== safeImageId);
      if (next.length === manifest.items.length) return false;
      await this.writeManifest(safeWorkId, { version: 1, items: next });
      await rm(join(this.workDir(safeWorkId), safeImageId), { recursive: true, force: true });
      return true;
    });
  }

  clearUnarchived(workId: string): Promise<number> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    return this.enqueue(safeWorkId, async () => {
      const manifest = await this.readManifest(safeWorkId);
      const kept: StagedGeneratedImage[] = [];
      const removed: StagedGeneratedImage[] = [];
      for (const item of manifest.items) {
        if (item.archivedEntryId) kept.push(item);
        else removed.push(item);
      }
      if (removed.length === 0) return 0;
      await this.writeManifest(safeWorkId, { version: 1, items: kept });
      const workDir = this.workDir(safeWorkId);
      await Promise.all(
        removed.map(item => rm(join(workDir, item.id), { recursive: true, force: true }).catch(() => undefined))
      );
      return removed.length;
    });
  }

  deleteWork(workId: string): Promise<void> {
    const safeWorkId = assertSafeSegment(workId, '作品标识');
    return this.enqueue(safeWorkId, async () => {
      await rm(this.workDir(safeWorkId), { recursive: true, force: true });
    });
  }

  private workDir(workId: string): string {
    return join(this.rootDir, workId);
  }

  private manifestPath(workId: string): string {
    return join(this.workDir(workId), 'manifest.json');
  }

  private enqueue<T>(workId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(workId) ?? Promise.resolve();
    const operation = previous.then(fn, fn);
    const tail = operation.then(
      () => undefined,
      () => undefined
    );
    this.queues.set(workId, tail);
    void tail.finally(() => {
      if (this.queues.get(workId) === tail) this.queues.delete(workId);
    });
    return operation;
  }

  private async readManifest(workId: string): Promise<WorkStagingManifest> {
    try {
      const parsed = JSON.parse(await readFile(this.manifestPath(workId), 'utf8')) as Partial<WorkStagingManifest>;
      return {
        version: 1,
        items: Array.isArray(parsed.items) ? parsed.items : []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, items: [] };
      throw error;
    }
  }

  private async writeManifest(workId: string, manifest: WorkStagingManifest): Promise<void> {
    const dir = this.workDir(workId);
    await mkdir(dir, { recursive: true });
    const target = this.manifestPath(workId);
    const temporary = `${target}.tmp`;
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await rename(temporary, target);
  }
}

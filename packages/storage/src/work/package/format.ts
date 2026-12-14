import Database from 'better-sqlite3';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress, createZstdDecompress } from 'node:zlib';

import {
  isImageFile,
  type Entry,
  type Work,
  type WorkFileInventory,
  type WorkPackageSource,
  type WorkPackageSummary
} from '@chaptale/creation/contracts';

import { SchemaVersionError } from '../../schema.ts';
import { workSchema } from '../database.ts';

/**
 * 作品包是一个 SQLite 文件。外层 package_meta 明文记录包格式、作品信息和条目数，user_version 记录作品库结构版本，
 * 读包信息不用解压；内容库整体压成一个 zstd 帧，按顺序分段存在 package_content。
 */
const packageFormat = 5;
/** v0.2.0 导出的未压缩格式：文件本身就是内容库，另带只有格式和作品信息的 package_meta。 */
const plainFormat = 3;
/**
 * 9 级加长距离匹配：修订快照之间、会话反复读到的章节相隔很远也能匹配上。窗口最大 2^27（128 MB），是 Node 解压默认接受的上限；
 * 导出时告知内容大小，小包的窗口随之缩小。图片等压不动的数据原样存放，被改动时解压照常完成，靠校验和发现。
 */
const compression = {
  [constants.ZSTD_c_compressionLevel]: 9,
  [constants.ZSTD_c_enableLongDistanceMatching]: 1,
  [constants.ZSTD_c_windowLog]: 27,
  [constants.ZSTD_c_checksumFlag]: 1
};
/** 压缩流每攒够这么多写成一段，导出时内存里只留一段。 */
const segmentSize = 8 * 1024 * 1024;

const packageSchema = `
  CREATE TABLE package_meta (format INTEGER NOT NULL, work TEXT NOT NULL, summary TEXT NOT NULL) STRICT;
  CREATE TABLE package_content (part INTEGER PRIMARY KEY, data BLOB NOT NULL) STRICT;
`;

/** 内容库是作品库的一致快照，另加会话历史、会话附件、作品技能和资料文件四张表；导入时写出文件后删除。 */
export const contentSchema = `
  CREATE TABLE package_sessions (name TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
  CREATE TABLE package_session_attachments (
    sessionId TEXT NOT NULL,
    attachmentId TEXT NOT NULL,
    fileName TEXT NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (sessionId, attachmentId, fileName)
  ) STRICT;
  CREATE TABLE package_skills (path TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
  CREATE TABLE package_files (entryId TEXT NOT NULL, fileName TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (entryId, fileName)) STRICT;
`;

type PackageMeta = { format: number; work: string; summary?: string };
type Segment = { part: number; data: Buffer };

/** 备份时的条目数：图片属于资料，目录不计入。 */
function summarize(database: Database.Database): WorkPackageSummary {
  const summary = { manuscripts: 0, resources: 0, images: 0 };
  const entries = database
    .prepare("SELECT section, kind, fileName FROM entries WHERE kind <> 'directory'")
    .iterate() as Iterable<Pick<Entry, 'section' | 'kind' | 'fileName'>>;
  for (const entry of entries) {
    if (entry.section === 'manuscript') summary.manuscripts++;
    else {
      summary.resources++;
      if (isImageFile(entry)) summary.images++;
    }
  }
  return summary;
}

/** 不是作品包、包格式过旧或比当前应用新时报错；格式 3 的包信息没有条目数。 */
function readMeta(database: Database.Database): PackageMeta {
  const meta = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'package_meta'").get()
    ? (database.prepare('SELECT * FROM package_meta').get() as PackageMeta)
    : undefined;
  if (!meta) throw new Error('所选文件不是 Chaptale 作品包');
  const version = database.pragma('user_version', { simple: true }) as number;
  if (meta.format < plainFormat) throw new Error('作品包由旧版本的 Chaptale 导出，请用当前版本重新导出');
  if (meta.format > packageFormat || version > workSchema.migrations.length + 1)
    throw new SchemaVersionError('作品包由更新版本的 Chaptale 导出，请升级应用后导入');
  return meta;
}

/** 按顺序逐段读出压缩流；每段单独查询，解压等待期间连接上没有未结束的查询。 */
function* readSegments(database: Database.Database): Generator<Buffer> {
  const next = database.prepare('SELECT part, data FROM package_content WHERE part > ? ORDER BY part LIMIT 1');
  for (let row = next.get(0) as Segment | undefined; row; row = next.get(row.part) as Segment | undefined)
    yield row.data;
}

/** zstd 对内容的报错：数据不完整（Z_BUF_ERROR），或校验和不符、无法解码（ZSTD_error_*）。 */
function isDamaged(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && (code === 'Z_BUF_ERROR' || code.startsWith('ZSTD_error_'));
}

/** 把内容库压缩写成作品包，条目数与结构版本取自内容库；压缩在线程池里进行，不占宿主的事件循环。 */
export async function writePackage(
  file: string,
  content: string,
  work: Work,
  inventory?: WorkFileInventory
): Promise<WorkPackageSummary> {
  const source = new Database(content, { readonly: true });
  let version: number;
  let summary: WorkPackageSummary;
  try {
    version = source.pragma('user_version', { simple: true }) as number;
    summary = summarize(source);
  } finally {
    source.close();
  }
  const database = new Database(file);
  try {
    database.exec('BEGIN');
    database.pragma(`user_version = ${version}`);
    database.exec(packageSchema);
    database
      .prepare('INSERT INTO package_meta VALUES (?, ?, ?)')
      .run(packageFormat, JSON.stringify(work), JSON.stringify({ ...summary, inventory }));
    const insert = database.prepare('INSERT INTO package_content (data) VALUES (?)');
    await pipeline(
      createReadStream(content),
      createZstdCompress({ params: compression, pledgedSrcSize: statSync(content).size }),
      async (compressed: AsyncIterable<Buffer>) => {
        let pending: Buffer[] = [];
        let size = 0;
        for await (const chunk of compressed) {
          pending.push(chunk);
          size += chunk.length;
          if (size < segmentSize) continue;
          insert.run(Buffer.concat(pending));
          pending = [];
          size = 0;
        }
        if (size) insert.run(Buffer.concat(pending));
      }
    );
    database.exec('COMMIT');
    return summary;
  } finally {
    database.close();
  }
}

export function parseWork(raw: string): Work {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('作品包元数据已损坏', { cause: error });
  }
  const work = parsed as Record<string, unknown> | null;
  if (
    !work ||
    typeof work !== 'object' ||
    typeof work.id !== 'string' ||
    !work.id ||
    work.id === '.' ||
    work.id === '..' ||
    path.basename(work.id) !== work.id ||
    /[\\/:]/.test(work.id) ||
    typeof work.title !== 'string' ||
    (work.kind !== 'novel' && work.kind !== 'script') ||
    typeof work.createdAt !== 'number' ||
    !Number.isFinite(work.createdAt) ||
    typeof work.updatedAt !== 'number' ||
    !Number.isFinite(work.updatedAt)
  ) {
    throw new Error('作品包内容无效：作品信息不合法');
  }
  return {
    id: work.id,
    title: work.title,
    kind: work.kind,
    createdAt: work.createdAt,
    updatedAt: work.updatedAt
  };
}

/** 同路径覆盖和原地写入都可能改变来源。只取文件身份与变动时间，预览不扫描压缩内容。 */
export function fileVersion(file: string): string {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

/** 读取包里的作品信息与条目数。 */
export function readWorkPackage(file: string) {
  const version = fileVersion(file);
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const meta = readMeta(database);
    const work = parseWork(meta.work);
    const { inventory, ...summary }: WorkPackageSummary & { inventory?: WorkFileInventory } =
      meta.summary === undefined ? summarize(database) : JSON.parse(meta.summary);
    return { work, summary, inventory, source: { workId: work.id, version } satisfies WorkPackageSource };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'SQLITE_NOTADB')
      throw new Error('所选文件不是 Chaptale 作品包', { cause: error });
    throw error;
  } finally {
    database.close();
  }
}

/** 把内容库写到 target：格式 4/5 流式解压；格式 3 的包本身就是内容库，取一致副本后去掉包信息。 */
export async function extractContent(file: string, target: string): Promise<WorkPackageSource> {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const meta = readMeta(database);
    const workId = parseWork(meta.work).id;
    if (meta.format === plainFormat) {
      database.prepare('VACUUM INTO ?').run(target);
      const content = new Database(target);
      try {
        content.exec('DROP TABLE package_meta');
      } finally {
        content.close();
      }
    } else {
      await pipeline(Readable.from(readSegments(database)), createZstdDecompress(), createWriteStream(target));
    }
    return { workId, version: fileVersion(file) };
  } catch (error) {
    // 包文件来自外部，云端没下载完或磁盘上写坏时报给作者。
    if (isDamaged(error)) throw new Error('作品包内容已损坏', { cause: error });
    throw error;
  } finally {
    database.close();
  }
}

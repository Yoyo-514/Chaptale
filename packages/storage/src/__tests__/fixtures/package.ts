import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extractContent, readWorkPackage, writePackage } from '../../work/package/format.ts';

/** 取出作品包的内容库交给 change 修改，再写回原路径；change 收到的连接在写回前关闭。 */
async function rewriteContent(
  file: string,
  change: (content: Database.Database) => void,
  write: (content: string) => Promise<void> | void
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'chaptale-package-content-'));
  try {
    const content = join(dir, 'content.sqlite');
    await extractContent(file, content);
    const database = new Database(content);
    try {
      change(database);
    } finally {
      database.close();
    }
    rmSync(file);
    await write(content);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 改动包里的作品库、会话、技能或资料文件，模拟外部改过的作品包。 */
export function editPackageContent(file: string, change: (content: Database.Database) => void): Promise<void> {
  const { work } = readWorkPackage(file);
  return rewriteContent(file, change, async content => {
    await writePackage(file, content, work);
  });
}

/** 改写成 v0.2.0 导出的未压缩格式 3：内容库本身，加上只有格式和作品信息的 package_meta。 */
export function toPlainPackage(file: string): Promise<void> {
  const { work } = readWorkPackage(file);
  return rewriteContent(
    file,
    content => {
      content.exec('DROP TABLE IF EXISTS package_session_attachments');
      content.exec('CREATE TABLE package_meta (format INTEGER NOT NULL, work TEXT NOT NULL) STRICT');
      content.prepare('INSERT INTO package_meta VALUES (3, ?)').run(JSON.stringify(work));
    },
    content => copyFileSync(content, file)
  );
}

/** 改写成格式 4 的压缩作品包（不含会话附件表），用于验证向后兼容。 */
export async function toFormat4Package(file: string): Promise<void> {
  const { work } = readWorkPackage(file);
  await rewriteContent(
    file,
    content => {
      content.exec('DROP TABLE IF EXISTS package_session_attachments');
    },
    async content => {
      await writePackage(file, content, work);
      const database = new Database(file);
      try {
        database.exec('UPDATE package_meta SET format = 4');
      } finally {
        database.close();
      }
    }
  );
}

/** 改动压缩流的最后一段，模拟没下载完整或写坏的作品包。 */
export function damagePackage(file: string, change: (data: Buffer) => Buffer): void {
  const database = new Database(file);
  try {
    const last = database.prepare('SELECT part, data FROM package_content ORDER BY part DESC LIMIT 1').get() as {
      part: number;
      data: Buffer;
    };
    database.prepare('UPDATE package_content SET data = ? WHERE part = ?').run(change(last.data), last.part);
  } finally {
    database.close();
  }
}

/** 压缩流分了几段。 */
export function packageSegments(file: string): number {
  const database = new Database(file, { readonly: true });
  try {
    return database.prepare('SELECT count(*) FROM package_content').pluck().get() as number;
  } finally {
    database.close();
  }
}

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  attachmentSizeLimitHint,
  maxAttachmentBytes,
  maxMessageAttachments,
  type MessageAttachmentInput
} from '../../protocol/index.ts';
import {
  existingSessionAttachmentsDir,
  inferAttachmentKind,
  inferAttachmentMimeType,
  isInsideSessionAttachments,
  locateSessionAttachment,
  materializeAttachments,
  moveSessionFiles,
  sanitizeAttachmentFileName,
  sessionAttachmentsDir
} from '../store.ts';

let root: string;
let sessionFile: string;
const sessionId = 'sess-001';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-attachments-'));
  const dir = join(root, 'sessions', 'unassigned');
  await mkdir(dir, { recursive: true });
  sessionFile = join(dir, '2026-01-01_sess-001.jsonl');
  await writeFile(sessionFile, '');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('会话附件落盘与路径边界', () => {
  it('支持 path、bytes 与 existing 三种来源落盘，区分位图与 SVG，并支持回滚清理', async () => {
    const sourceText = join(root, 'notes.txt');
    const sourceSvg = join(root, 'diagram.svg');
    await writeFile(sourceText, '背景设定正文');
    await writeFile(sourceSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );

    const first = await materializeAttachments(sessionFile, sessionId, [
      { source: 'path', path: sourceText },
      { source: 'path', path: sourceSvg },
      { source: 'bytes', data: pngBytes, name: '截图:01?.png', mimeType: 'image/png' }
    ]);

    expect(first.attachments).toHaveLength(3);
    expect(first.attachments[0]).toMatchObject({ name: 'notes.txt', mimeType: 'text/plain', kind: 'file' });
    expect(first.attachments[1]).toMatchObject({ name: 'diagram.svg', mimeType: 'image/svg+xml', kind: 'file' });
    expect(first.attachments[2]).toMatchObject({ name: '截图_01_.png', mimeType: 'image/png', kind: 'image' });

    const located = await locateSessionAttachment(sessionFile, sessionId, first.attachments[0]!.id);
    expect(await readFile(located.path, 'utf8')).toBe('背景设定正文');

    // existing 来源复用已落盘附件，不生成新目录；回滚时也不删除既有目录。
    const reused = await materializeAttachments(sessionFile, sessionId, [
      { source: 'existing', attachmentId: first.attachments[0]!.id },
      { source: 'bytes', data: new Uint8Array([1, 2, 3]), name: 'extra.bin', mimeType: 'application/octet-stream' }
    ]);
    expect(reused.attachments[0]!.id).toBe(first.attachments[0]!.id);
    const createdId = reused.attachments[1]!.id;
    await reused.rollback();

    await expect(locateSessionAttachment(sessionFile, sessionId, createdId)).rejects.toThrow('附件文件不存在');
    expect((await locateSessionAttachment(sessionFile, sessionId, first.attachments[0]!.id)).name).toBe('notes.txt');
  });

  it('强制校验数量上限与 25 MB 体积上限（含引导 Agent 用工具读取提示），失败前不写盘', async () => {
    const tooMany: MessageAttachmentInput[] = Array.from({ length: maxMessageAttachments + 1 }, (_, i) => ({
      source: 'bytes',
      data: new Uint8Array([i]),
      name: `file-${i}.txt`,
      mimeType: 'text/plain'
    }));
    await expect(materializeAttachments(sessionFile, sessionId, tooMany)).rejects.toThrow(
      `最多附带 ${maxMessageAttachments} 个附件`
    );

    const oversized = new Uint8Array(maxAttachmentBytes + 1);
    await expect(
      materializeAttachments(sessionFile, sessionId, [
        { source: 'bytes', data: new Uint8Array([1]), name: 'ok.txt', mimeType: 'text/plain' },
        { source: 'bytes', data: oversized, name: 'huge.pdf', mimeType: 'application/pdf' }
      ])
    ).rejects.toThrow(attachmentSizeLimitHint);

    // 校验在写盘前完成，目录不应被创建。
    expect(await existingSessionAttachmentsDir(sessionFile, sessionId)).toBeNull();
  });

  it('非法路径段被拒绝，会话附件归属判定隔离其他会话与符号链接逃逸', async () => {
    const { attachments } = await materializeAttachments(sessionFile, sessionId, [
      { source: 'bytes', data: new Uint8Array([65, 66]), name: 'a.txt', mimeType: 'text/plain' }
    ]);
    const located = await locateSessionAttachment(sessionFile, sessionId, attachments[0]!.id);
    const realFile = await realpath(located.path);

    expect(await isInsideSessionAttachments(sessionFile, sessionId, realFile)).toBe(true);
    expect(await isInsideSessionAttachments(sessionFile, 'other-session', realFile)).toBe(false);
    expect(await isInsideSessionAttachments(sessionFile, '../escape', realFile)).toBe(false);

    // 指向外部文件的符号链接经 realpath 解析后落在附件目录外，不得放行。
    const outside = join(root, 'secret.txt');
    await writeFile(outside, 'secret');
    const linkDir = join(sessionAttachmentsDir(sessionFile, sessionId), 'linked');
    await mkdir(linkDir, { recursive: true });
    await symlink(outside, join(linkDir, 'escape.txt')).catch(() => undefined);
    expect(await isInsideSessionAttachments(sessionFile, sessionId, await realpath(outside))).toBe(false);

    await expect(locateSessionAttachment(sessionFile, sessionId, '../other')).rejects.toThrow('附件标识无效');
  });

  it('未归属会话归入作品时随 JSONL 迁移附件目录，且保留名称与类型推导规则', async () => {
    const { attachments } = await materializeAttachments(sessionFile, sessionId, [
      { source: 'bytes', data: new Uint8Array([97, 98, 99]), name: 'ref.md', mimeType: 'text/markdown' }
    ]);
    const targetFile = join(root, 'sessions', 'work-1', '2026-01-01_sess-001.jsonl');
    moveSessionFiles(sessionFile, targetFile, sessionId);
    await expect(readFile(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(targetFile, 'utf8')).toBe('');

    expect(await existingSessionAttachmentsDir(sessionFile, sessionId)).toBeNull();
    const movedDir = await existingSessionAttachmentsDir(targetFile, sessionId);
    expect(movedDir).toBe(sessionAttachmentsDir(targetFile, sessionId));
    expect(await readdir(movedDir!)).toContain(attachments[0]!.id);

    expect(sanitizeAttachmentFileName('  ..  ', 'image/webp')).toBe('attachment.webp');
    expect(inferAttachmentMimeType('photo.JPG')).toBe('image/jpeg');
    expect(inferAttachmentKind('photo.JPG', 'application/octet-stream')).toBe('image');
    expect(inferAttachmentKind('vector.svg', 'image/svg+xml')).toBe('file');
  });
});

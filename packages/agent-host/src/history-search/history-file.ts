import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import type { IndexedSessionFile, IndexedSessionMessage } from '@chaptale/creation';

import { decodeUserPrompt } from '../conversation/user-prompt.ts';

type HistoryMessage = Pick<IndexedSessionMessage, 'entryId' | 'role' | 'text' | 'selection' | 'meta'> & {
  time: number;
};

/**
 * 一行历史里的作者消息或 Agent 回复：可搜索的正文，作者消息另带选区原文与引用/附件名称；思考、工具调用与工具结果不搜。
 * time 与 pi 列出历史时的“最近活动”取法一致：用消息自带的时间，没有时用记录时间。
 */
export function historyMessage(value: unknown): HistoryMessage | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as {
    type?: unknown;
    id?: unknown;
    timestamp?: unknown;
    message?: { role?: unknown; content?: unknown; timestamp?: unknown } | null;
  };
  const { message } = entry;
  if (entry.type !== 'message' || typeof entry.id !== 'string' || typeof message !== 'object' || !message) return null;
  const { role, content } = message;
  if ((role !== 'user' && role !== 'assistant') || !('content' in message)) return null;
  const parsed = typeof message.timestamp === 'number' ? message.timestamp : Date.parse(String(entry.timestamp));
  const time = Number.isNaN(parsed) ? 0 : parsed;
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
        : '';
  if (role === 'assistant') return { entryId: entry.id, role, text: raw, selection: '', meta: '', time };
  const { text, editorContext, references, attachments } = decodeUserPrompt(raw);
  const metaParts = [...(references?.map(item => item.title) ?? []), ...(attachments?.map(item => item.name) ?? [])];
  return {
    entryId: entry.id,
    role,
    text,
    selection: editorContext?.selection ?? '',
    meta: metaParts.join('\n'),
    time
  };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function readRange(file: Awaited<ReturnType<typeof open>>, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.alloc(end - start);
  await file.read(buffer, 0, buffer.length, start);
  return buffer;
}

/**
 * 读出历史文件在索引记录之后追加的完整行；最后一行还没写完时留到下次。
 * pi 只在文件末尾追加，索引记下的最后一行仍在原处时只读新增部分，否则（文件被换掉或变短）整份重读并 reset。
 * 没有正文和选区的消息（只调用工具的回复）不进索引，但仍计入最近活动时间。文件没变时返回 null。
 */
export async function readAppended(
  path: string,
  indexed: IndexedSessionFile | undefined
): Promise<{ file: IndexedSessionFile; messages: IndexedSessionMessage[]; reset: boolean } | null> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    let previous: IndexedSessionFile | undefined;
    if (indexed) {
      const kept =
        indexed.size <= size && sha256(await readRange(handle, indexed.tailOffset, indexed.size)) === indexed.tailHash;
      if (kept && indexed.size === size) return null;
      if (kept) previous = indexed;
    }
    const start = previous?.size ?? 0;
    const bytes = await readRange(handle, start, size);
    const messages: IndexedSessionMessage[] = [];
    let modified = previous?.modified ?? 0;
    let lastEntryId = previous?.lastEntryId ?? null;
    let hasBranches = previous?.hasBranches ?? false;
    let tail = previous ? { offset: previous.tailOffset, end: previous.size } : { offset: 0, end: 0 };
    for (let from = 0; ;) {
      const newline = bytes.indexOf(0x0a, from);
      if (newline === -1) break;
      const line = bytes.subarray(from, newline);
      const offset = start + from;
      tail = { offset, end: start + newline + 1 };
      from = newline + 1;
      let value: unknown;
      try {
        value = JSON.parse(line.toString('utf8'));
      } catch {
        // 损坏的行跳过，其余消息照常可搜。
        continue;
      }
      // 线性历史始终接在上一条记录后。只在出现过回退的文件里查版本，无分支会话仍然只读命中行。
      if (value && typeof value === 'object' && 'parentId' in value && 'id' in value && typeof value.id === 'string') {
        if (value.parentId !== lastEntryId) hasBranches = true;
        lastEntryId = value.id;
      }
      const message = historyMessage(value);
      if (!message) continue;
      const { time, ...searchable } = message;
      modified = Math.max(modified, time);
      if (searchable.text || searchable.selection || searchable.meta)
        messages.push({ ...searchable, offset, length: line.length });
    }
    if (previous && tail.end === previous.size) return null;
    // 走到这里时 tail 是这次读到的行（或整份重读时还没有完整的行），都在 bytes 范围内。
    const tailHash = sha256(bytes.subarray(tail.offset - start, tail.end - start));
    return {
      file: { path, size: tail.end, tailOffset: tail.offset, tailHash, modified, lastEntryId, hasBranches },
      messages,
      reset: indexed !== undefined && !previous
    };
  } finally {
    await handle.close();
  }
}

/** 按索引记下的位置读回一行。 */
export async function readLine(path: string, offset: number, length: number): Promise<unknown> {
  const handle = await open(path, 'r');
  try {
    return JSON.parse((await readRange(handle, offset, offset + length)).toString('utf8'));
  } finally {
    await handle.close();
  }
}

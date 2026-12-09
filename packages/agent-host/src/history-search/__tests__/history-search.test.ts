import { SessionManager } from '@earendil-works/pi-coding-agent';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { IndexedSessionFile, IndexedSessionMessage, SessionIndexRepository } from '@chaptale/creation';

import { encodeUserPrompt } from '../../conversation/user-prompt.ts';
import { HistorySearch } from '../history-search.ts';

class InMemorySessionIndex implements SessionIndexRepository {
  private readonly fileMap = new Map<string, IndexedSessionFile>();
  private readonly messageMap = new Map<string, IndexedSessionMessage[]>();

  files(): IndexedSessionFile[] {
    return [...this.fileMap.values()];
  }

  append(file: IndexedSessionFile, messages: IndexedSessionMessage[], reset: boolean): void {
    this.fileMap.set(file.path, file);
    const prev = reset ? [] : (this.messageMap.get(file.path) ?? []);
    this.messageMap.set(file.path, [...prev, ...messages]);
  }

  forget(paths: string[]): void {
    for (const path of paths) {
      this.fileMap.delete(path);
      this.messageMap.delete(path);
    }
  }

  search(terms: string[], paths: string[], limit: number) {
    const counts = new Map<string, number>();
    const hits: {
      path: string;
      entryId: string;
      role: 'user' | 'assistant';
      offset: number;
      length: number;
    }[] = [];
    for (const path of paths) {
      const list = this.messageMap.get(path) ?? [];
      for (const msg of list) {
        const combined = `${msg.text} ${msg.selection} ${msg.meta ?? ''}`.toLowerCase();
        if (!terms.every(t => combined.includes(t.toLowerCase()))) continue;
        counts.set(path, (counts.get(path) ?? 0) + 1);
        if (hits.length < limit) {
          hits.push({
            path,
            entryId: msg.entryId,
            role: msg.role,
            offset: msg.offset,
            length: msg.length
          });
        }
      }
    }
    return { counts, hits };
  }
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-history-search-'));
  await mkdir(join(root, 'sessions'), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('HistorySearch', () => {
  it('按 @ 引用标题与附件文件名命中消息并标记 inMeta', async () => {
    const manager = SessionManager.create(root, join(root, 'sessions'));
    const encoded = await encodeUserPrompt('请校对时间线', undefined, 'w-1', [], {
      references: [{ workId: 'w-1', entryId: 'e-1', title: '永乐大典考据', section: 'resource', kind: 'document' }],
      attachments: [{ id: 'a-1', name: '宫廷平面图.png', mimeType: 'image/png', size: 1024, kind: 'image' }]
    });
    manager.appendMessage({ role: 'user', content: encoded, timestamp: Date.now() });
    const file = manager.getSessionFile()!;

    const search = new HistorySearch({
      index: new InMemorySessionIndex(),
      files: async () => [{ file, workId: 'w-1' }],
      emit: () => undefined
    });

    const byRef = await search.search('永乐大典', 'all');
    expect(byRef).toHaveLength(1);
    expect(byRef[0]!.hits[0]).toMatchObject({ inSelection: false, inMeta: true });
    expect(byRef[0]!.hits[0]!.snippet).toContain('永乐大典考据');

    const byAttachment = await search.search('宫廷平面图', 'all');
    expect(byAttachment).toHaveLength(1);
    expect(byAttachment[0]!.hits[0]).toMatchObject({ inSelection: false, inMeta: true });
    expect(byAttachment[0]!.hits[0]!.snippet).toContain('宫廷平面图.png');

    const byText = await search.search('时间线', 'all');
    expect(byText[0]!.hits[0]!.inMeta).toBeUndefined();
  });
});

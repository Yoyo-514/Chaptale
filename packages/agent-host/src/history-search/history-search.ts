import type { IndexedSessionFile, SessionIndexRepository } from '@chaptale/creation';
import { containsAllTerms, searchTerms, termPattern } from '@chaptale/creation/text';

import type {
  HistoryMessageVersion,
  HistorySearchHit,
  HistorySearchScope,
  HistorySearchSession,
  HostChange
} from '../protocol/index.ts';
import { historyMessage, readAppended, readLine } from './history-file.ts';
import { readMessageVersions } from './message-versions.ts';

/** 结果最多列出的命中消息数，和全作品搜索一致。 */
const hitLimit = 200;
/** 摘录在命中处之前、之后各取的字数。 */
const snippetBefore = 24;
const snippetAfter = 80;

/** 宿主管理的一份历史文件；workId 为 null 是独立会话。 */
export interface HistoryFile {
  file: string;
  workId: string | null;
}

export interface HistorySearchOptions {
  index: SessionIndexRepository;
  /** 宿主管理的全部历史文件，与“全部历史”列表同一范围；只列文件，不读内容。 */
  files: () => Promise<HistoryFile[]>;
  emit: (change: HostChange) => void;
}

function inScope(item: HistoryFile, scope: HistorySearchScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'independent') return item.workId === null;
  return item.workId === scope.workId;
}

/** 落在代理对后半的位置退到整个字之前，摘录不会拆开 emoji 这类字符。 */
function charBoundary(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return code >= 0xdc00 && code <= 0xdfff ? at - 1 : at;
}

/** 命中处前后的一段，换行与连续空白压成一个空格。 */
function snippet(text: string, index: number): string {
  const start = charBoundary(text, Math.max(0, index - snippetBefore));
  const end = charBoundary(text, Math.min(text.length, index + snippetAfter));
  const body = text.slice(start, end).replace(/\s+/gu, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * 搜索会话历史：每次搜索前把范围内历史文件新增的内容补进会话索引，不跑后台任务。
 * 搜索依次进行，两次补索引不会同时写同一份文件的记录。
 */
export class HistorySearch {
  private readonly options: HistorySearchOptions;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly versions = new Map<string, Map<string, HistoryMessageVersion>>();

  constructor(options: HistorySearchOptions) {
    this.options = options;
  }

  search(query: string, scope: HistorySearchScope): Promise<HistorySearchSession[]> {
    const result = this.queue.then(() => this.run(query, scope));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async run(query: string, scope: HistorySearchScope): Promise<HistorySearchSession[]> {
    const terms = searchTerms(query);
    if (!terms.length) return [];
    const files = await this.options.files();
    const scoped = files.filter(item => inScope(item, scope));
    const indexed = await this.update(files, scoped);
    // 范围内的文件都已进索引；最近活动的会话排在前面，超出上限时先列它们的命中。
    const paths = scoped.map(item => item.file).sort((a, b) => indexed.get(b)!.modified - indexed.get(a)!.modified);
    const { counts, hits } = this.options.index.search(terms, paths, hitLimit);
    const pattern = termPattern(terms);
    const listed = new Map<string, HistorySearchHit[]>();
    for (const hit of hits) {
      // SAFETY: 索引只记可搜索的消息行，历史文件只在末尾追加，按记下的位置读回的仍是这一行。
      const message = historyMessage(await readLine(hit.path, hit.offset, hit.length))!;
      const missingFromText = terms.filter(term => !containsAllTerms(message.text, [term]));
      const inSelection =
        missingFromText.length > 0 &&
        message.selection.length > 0 &&
        containsAllTerms(message.selection, missingFromText);
      const meta = message.meta ?? '';
      const inMeta = !inSelection && missingFromText.length > 0 && meta.length > 0;
      const source = inSelection ? message.selection : inMeta ? meta : message.text;
      const index = Math.max(0, source.search(inSelection || inMeta ? termPattern(missingFromText) : pattern));
      const list = listed.get(hit.path) ?? [];
      list.push({
        entryId: hit.entryId,
        role: hit.role,
        snippet: snippet(source, index),
        inSelection,
        ...(inMeta && { inMeta: true })
      });
      listed.set(hit.path, list);
    }
    const results: HistorySearchSession[] = [];
    for (const file of paths) {
      const count = counts.get(file);
      if (!count) continue;
      const result: HistorySearchSession = { file, count, hits: listed.get(file) ?? [] };
      if (result.hits.length && indexed.get(file)!.hasBranches) {
        let versions = this.versions.get(file);
        if (!versions) this.versions.set(file, (versions = await readMessageVersions(file)));
        const groups = new Set<HistoryMessageVersion>();
        for (const hit of result.hits) {
          const version = versions.get(hit.entryId);
          if (!version) continue;
          hit.versionId = version.entryId;
          groups.add(version);
        }
        if (groups.size) result.versions = [...groups];
      }
      results.push(result);
    }
    return results;
  }

  /** 补进范围内文件的新内容，忘掉已不存在（删除、归入作品后改了位置）的文件；返回补完后的全部索引记录。 */
  private async update(files: HistoryFile[], scoped: HistoryFile[]): Promise<Map<string, IndexedSessionFile>> {
    const { index, emit } = this.options;
    const indexed = new Map(index.files().map(file => [file.path, file]));
    const existing = new Set(files.map(item => item.file));
    const gone = [...indexed.keys()].filter(path => !existing.has(path));
    index.forget(gone);
    for (const path of gone) {
      indexed.delete(path);
      this.versions.delete(path);
    }
    // 范围内有还没进索引的文件时告诉界面，第一次搜索要从头读全部历史。
    const building = scoped.some(item => !indexed.has(item.file));
    if (building) emit({ kind: 'history-index', building: true });
    try {
      for (const item of scoped) {
        const appended = await readAppended(item.file, indexed.get(item.file));
        if (!appended) continue;
        this.versions.delete(item.file);
        index.append(appended.file, appended.messages, appended.reset);
        indexed.set(item.file, appended.file);
      }
    } finally {
      if (building) emit({ kind: 'history-index', building: false });
    }
    return indexed;
  }
}

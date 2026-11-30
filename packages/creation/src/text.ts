/** 汉字逐字计数，其他字母数字连续段计一个词；插图行不计，标题与资料属性由调用方分开。 */
export function countDocumentWords(content: string): number {
  return (
    content.replace(illustrationLine, '').match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)?.length ?? 0
  );
}

/** 插图独占一行：`![说明](entry:<图片文件条目ID>)`，只在 Markdown 文稿中生效；行尾的 \r 留在原文中。 */
const illustrationLine = /^!\[([^\]\n]*)\]\(entry:([\w-]+)\)(?=\r?$)/gmu;
/** Agent 看到的插图占位：`[插图：说明 entry:<ID>]`。 */
const placeholderLine = /^\[插图：([^\]\n]*?) entry:([\w-]+)\](?=\r?$)/gmu;

export interface Illustration {
  caption: string;
  entryId: string;
}

export function parseIllustration(line: string): Illustration | null {
  const match = new RegExp(illustrationLine.source, 'u').exec(line);
  return match ? { caption: match[1]!, entryId: match[2]! } : null;
}

export function formatIllustration({ caption, entryId }: Illustration): string {
  return `![${caption}](entry:${entryId})`;
}

export function illustrationIds(content: string): Set<string> {
  return new Set([...content.matchAll(illustrationLine)].map(match => match[2]!));
}

export function toIllustrationPlaceholders(content: string): string {
  return content.replace(illustrationLine, (_line, caption: string, id: string) => `[插图：${caption} entry:${id}]`);
}

export function fromIllustrationPlaceholders(text: string): string {
  return text.replace(placeholderLine, (_line, caption: string, id: string) =>
    formatIllustration({ caption, entryId: id })
  );
}

/** 关键词之间的分隔：空白、标点和符号。 */
const termSeparators = /[^\p{L}\p{N}\p{M}]+/gu;

/** 按空白和标点把查询分成关键词，去重；只含标点的部分不算关键词。 */
export function searchTerms(query: string): string[] {
  return [...new Set(query.split(termSeparators).filter(word => /[\p{L}\p{N}]/u.test(word)))];
}

/**
 * 原文里一处关键词：不分大小写的字面包含；关键词以汉字以外的字母数字开头时，须在词首出现，“Lin”能找到“Linda”，找不到“Berlin”。
 * 关键词只由字母、数字和附加符号组成，不含正则的特殊字符。
 */
function termSource(term: string): string {
  return /^(?!\p{Script=Han})[\p{L}\p{N}]/u.test(term)
    ? String.raw`(?<!(?!\p{Script=Han})[\p{L}\p{N}\p{M}])${term}`
    : term;
}

/** 匹配任一关键词的全局正则，供高亮和截取摘录；较长的关键词优先。 */
export function termPattern(terms: readonly string[]): RegExp {
  const sources = [...terms].sort((a, b) => b.length - a.length).map(termSource);
  return new RegExp(sources.join('|'), 'giu');
}

/** 每个关键词都在原文中出现。 */
export function containsAllTerms(text: string, terms: readonly string[]): boolean {
  return terms.every(term => new RegExp(termSource(term), 'iu').test(text));
}

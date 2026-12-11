/** 字数统计口径：words 为含标点按词（默认），characters 为非空白全字符。 */
export type WordCountMode = 'words' | 'characters';

/** 文档正文统计明细；仅统计正文，不含标题与资料属性。 */
export interface DocumentTextStats {
  /** 含标点按词：中日韩字符逐字、标点逐个、非中日韩字母数字连续段计一个词；不计空白。 */
  words: number;
  /** 非空白全字符：所有非空白可见字符逐个计数（按 Unicode 码点）。 */
  characters: number;
  /** 不含标点纯词字：中日韩字符逐字、非中日韩字母数字连续段计一个词；不计标点与空白。 */
  wordsWithoutPunctuation: number;
  /** 非空段落数。 */
  paragraphs: number;
}

export type DocumentTextFormat = 'txt' | 'markdown' | null | undefined;

/** 插图独占一行：`![说明](entry:<图片文件条目ID>)`，行尾的 \r 留在原文中。 */
export const ILLUSTRATION_LINE_PATTERN = /^!\[([^\]\n]*)\]\(entry:([\w-]+)\)(?=\r?$)/gmu;

/** 中日韩按单字计数的文字脚本：汉字、日文平/片假名、韩文。 */
const CJK_CHAR = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]`;

/** 含标点按词：中日韩单字 | 非中日韩字母数字连续词 | 其余单个非空白字符（标点/符号）。 */
const WORD_WITH_PUNCT_RE = new RegExp(`${CJK_CHAR}|(?:(?!${CJK_CHAR})[\\p{L}\\p{N}])+|[^\\s]`, 'gu');

/** 不含标点纯词字：中日韩单字 | 非中日韩字母数字连续词。 */
const WORD_WITHOUT_PUNCT_RE = new RegExp(`${CJK_CHAR}|(?:(?!${CJK_CHAR})[\\p{L}\\p{N}])+`, 'gu');

/** 非空白可见字符（按 Unicode 码点计数，避免代理对被拆成 2）。 */
const NON_WHITESPACE_CHAR_RE = /[^\s]/gu;

const FENCE_LINE_RE = /^[ \t]*(?:`{3,}|~{3,})/;
const HORIZONTAL_RULE_RE = /^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|={2,})[ \t]*$/;
const TABLE_SEPARATOR_RE = /^[ \t]*\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?[ \t]*$/;
const LINK_DEF_LINE_RE = /^[ \t]*\[[^\]\n]+\]:[ \t]*\S+.*$/;
const BLOCK_PREFIX_RE = /^(?:[ \t]*>[ \t]?|[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/;
const HEADING_PREFIX_RE = /^[ \t]*#{1,6}[ \t]+/;
const HEADING_SUFFIX_RE = /[ \t]+#+[ \t]*$/;
const TABLE_ROW_RE = /^[ \t]*\|.*\|[ \t]*$/;

const INLINE_CODE_RE = /(`+)([^\n`]+?)\1/g;
const HTML_COMMENT_RE = /<!--.*?-->/g;
const MARKDOWN_IMAGE_RE = /!\[[^\]\n]*\]\([^)\n]*\)/g;
const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\([^)\n]*\)/g;
const REFERENCE_LINK_RE = /\[([^\]\n]+)\]\[[^\]\n]*\]/g;
const AUTOLINK_RE = /<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/gi;
const ASCII_HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\s*\/?>/g;
const ESCAPED_CHAR_RE = /\\([\\`*_{}[\]()#+\-.!~|<>])/g;

const EMPHASIS_PATTERNS: readonly RegExp[] = [
  /\*\*\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*\*\*/g,
  /\*\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*\*/g,
  /\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*/g,
  /~~([^\s~\n](?:[^~\n]*?[^\s~\n])?)~~/g,
  /(?<![\p{L}\p{N}])___([^\s_\n](?:[^_\n]*?[^\s_\n])?)___(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}])__([^\s_\n](?:[^_\n]*?[^\s_\n])?)__(?![\p{L}\p{N}])/gu,
  /(?<![\p{L}\p{N}])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?![\p{L}\p{N}])/gu
];

function stripInlineMarkdown(line: string): string {
  const preserved: string[] = [];
  const hold = (value: string) => `\uE000${preserved.push(value) - 1}\uE001`;
  let text = line
    .replace(INLINE_CODE_RE, (_match, _ticks: string, body: string) => hold(body))
    .replace(ESCAPED_CHAR_RE, (_match, char: string) => hold(char));

  text = text
    .replace(HTML_COMMENT_RE, '')
    .replace(MARKDOWN_IMAGE_RE, '')
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(REFERENCE_LINK_RE, '$1')
    .replace(AUTOLINK_RE, '$1')
    .replace(ASCII_HTML_TAG_RE, '');

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const pattern of EMPHASIS_PATTERNS) {
      const next = text.replace(pattern, '$1');
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
    if (!changed) break;
  }

  if (preserved.length > 0) {
    text = text.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => preserved[Number(index)] ?? '');
  }
  return text;
}

/** 剥离 Markdown 常见排版语法，只保留正文可见文字与标点；TXT 原文不走这里。 */
export function stripMarkdownForCount(content: string): string {
  const withoutIllustrations = content.replace(ILLUSTRATION_LINE_PATTERN, '');
  const lines = withoutIllustrations.split(/\r?\n/);
  const result: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLength = 0;

  for (const rawLine of lines) {
    const fenceMatch = FENCE_LINE_RE.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[0].trim();
      const char = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = char;
        fenceLength = marker.length;
        result.push('');
        continue;
      }
      if (char === fenceChar && marker.length >= fenceLength && rawLine.trim().replaceAll(char, '') === '') {
        fenceChar = null;
        fenceLength = 0;
        result.push('');
        continue;
      }
    }

    if (fenceChar !== null) {
      result.push(rawLine);
      continue;
    }

    if (HORIZONTAL_RULE_RE.test(rawLine) || TABLE_SEPARATOR_RE.test(rawLine) || LINK_DEF_LINE_RE.test(rawLine)) {
      result.push('');
      continue;
    }

    let line = rawLine;
    while (BLOCK_PREFIX_RE.test(line)) {
      line = line.replace(BLOCK_PREFIX_RE, '');
    }
    if (HEADING_PREFIX_RE.test(line)) {
      line = line.replace(HEADING_PREFIX_RE, '').replace(HEADING_SUFFIX_RE, '');
    }
    if (TABLE_ROW_RE.test(line)) {
      line = line.replaceAll('|', ' ');
    }
    result.push(stripInlineMarkdown(line));
  }

  return result.join('\n');
}

function normalizeForCount(content: string, format?: DocumentTextFormat): string {
  if (!content) return '';
  return format === 'markdown' ? stripMarkdownForCount(content) : content.replace(ILLUSTRATION_LINE_PATTERN, '');
}

/** 一次计算文档正文的完整统计明细；Markdown 会先剥离排版语法，TXT 仅过滤插图独占行。 */
export function countDocumentStats(content: string, format?: DocumentTextFormat): DocumentTextStats {
  const normalized = normalizeForCount(content, format);
  if (!normalized) {
    return { words: 0, characters: 0, wordsWithoutPunctuation: 0, paragraphs: 0 };
  }
  const words = normalized.match(WORD_WITH_PUNCT_RE)?.length ?? 0;
  const characters = normalized.match(NON_WHITESPACE_CHAR_RE)?.length ?? 0;
  const wordsWithoutPunctuation = normalized.match(WORD_WITHOUT_PUNCT_RE)?.length ?? 0;
  let paragraphs = 0;
  for (const line of normalized.split(/\r?\n/)) {
    if (line.trim().length > 0) paragraphs += 1;
  }
  return { words, characters, wordsWithoutPunctuation, paragraphs };
}

/** 默认口径（含标点按词）：汉字/假名/韩文逐字、标点逐个、英文与数字按词。 */
export function countDocumentWords(content: string, format?: DocumentTextFormat): number {
  return countDocumentStats(content, format).words;
}

/** 非空白全字符口径（网文平台口径）：所有非空白可见字符逐个计 1。 */
export function countDocumentCharacters(content: string, format?: DocumentTextFormat): number {
  return countDocumentStats(content, format).characters;
}

/** 根据当前口径从统计对象或条目元数据取值。 */
export function pickWordCount(
  counts: { wordCount: number; charCount: number } | { words: number; characters: number },
  mode: WordCountMode
): number {
  if ('words' in counts) return mode === 'characters' ? counts.characters : counts.words;
  return mode === 'characters' ? counts.charCount : counts.wordCount;
}

import { markdown } from '@codemirror/lang-markdown';

// 默认 CommonMark 的行内标记不会从非 ASCII 字符、英文字母或数字开始。裸网址等扩展不满足这个条件。
function isProse(code: number) {
  return (
    code >= 0x80 ||
    (code >= 0x30 && code <= 0x39) || // 0–9
    (code >= 0x41 && code <= 0x5a) || // A–Z
    (code >= 0x61 && code <= 0x7a) // a–z
  );
}

/** 连续单换行的正文可能是一整个段落。普通文字只推进解析位置，不逐字尝试所有行内规则。 */
export const writingMarkdown = markdown({
  extensions: {
    parseInline: [
      {
        name: 'Prose',
        before: 'Escape',
        parse(cx, next, pos) {
          if (!isProse(next)) return -1;
          let end = pos + 1;
          while (end < cx.end && isProse(cx.char(end))) end++;
          return end;
        }
      }
    ]
  }
});

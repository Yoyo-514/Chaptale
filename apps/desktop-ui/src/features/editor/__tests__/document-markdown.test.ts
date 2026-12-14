import { markdown } from '@codemirror/lang-markdown';
import { foldable, syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { highlightTree } from '@lezer/highlight';
import { afterEach, expect, it } from 'vitest';

import { writingHighlight } from '../codemirror/theme';
import { createDocumentView } from '../codemirror/view';

let editor: ReturnType<typeof createDocumentView>;

function open(content: string) {
  editor = createDocumentView(document.body, content, { markdown: true, large: false });
  return document.querySelector<HTMLElement>('[aria-label="文档正文"]')!;
}

afterEach(() => editor.destroy());

function highlights(state: EditorState) {
  const spans: [number, number, string][] = [];
  highlightTree(syntaxTree(state), writingHighlight, (from, to, style) => spans.push([from, to, style]));
  return spans;
}

it('中英文和数字紧邻标记时，插入跨行加粗前后的语法和高亮范围与原生 Markdown 一致', () => {
  const before = '清晨，路边的积雪开始融化。\n'.repeat(80) + '阿青A12𠀀，';
  const middle = '远处的塔\n和渡口';
  const after = '亮了。`灯火`与[小船](entry:boat)靠岸。  \nA_B_2\\*星光&amp;月色。 www.example.test';
  open(before + middle + after);

  function check(content: string) {
    const native = EditorState.create({ doc: content, extensions: markdown() });
    const state = editor.getState();
    expect(state.doc.toString()).toBe(content);
    expect(syntaxTree(state).toString()).toBe(syntaxTree(native).toString());
    expect(highlights(state)).toEqual(highlights(native));
  }

  check(before + middle + after);
  editor.dispatch({
    changes: [
      { from: before.length, insert: '**' },
      { from: before.length + middle.length, insert: '**' }
    ]
  });
  check(`${before}**${middle}**${after}`);
});

it('标题下插入多行正文后，折叠范围到下一个同级标题为止', () => {
  const heading = '# 卷一A1';
  const content = `${heading}\n第一段。\n# 卷二B2`;
  open(content);
  const insert = '\n## 渡口\n船到了。\n```md\n# 代码中的标题\n```';
  editor.dispatch({ changes: { from: editor.getState().doc.line(2).to, insert } });

  const state = editor.getState();
  expect(editor.headings().map(item => item.title)).toEqual(['卷一A1', '渡口', '卷二B2']);
  expect(foldable(state, 0, heading.length)).toEqual({
    from: heading.length,
    to: state.doc.toString().indexOf('\n# 卷二')
  });
});

it('引用中的有序列表回车续号，退格只移除新行的列表标记', () => {
  const line = '> 1. 渡口A12';
  const body = open(line);
  editor.dispatch({ selection: { anchor: line.length } });
  body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(editor.getState().doc.toString()).toBe(`${line}\n> 2. `);
  body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
  expect(editor.getState().doc.toString()).toBe(`${line}\n>    `);
});

it('选中文字粘贴网址会生成链接，在已有链接里粘贴不嵌套链接', () => {
  const label = '渡口A12𠀀';
  const body = open(label);
  const url = 'https://example.test/';
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', url);
  const paste = () =>
    body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));

  editor.dispatch({ selection: { anchor: 0, head: label.length } });
  paste();
  expect(editor.getState().doc.toString()).toBe(`[${label}](${url})`);
  expect(editor.selection().text).toBe(label);
  paste();
  expect(editor.getState().doc.toString()).toBe(`[${url}](${url})`);
});

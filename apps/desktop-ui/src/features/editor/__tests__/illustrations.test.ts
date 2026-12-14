import { afterEach, expect, it } from 'vitest';

import type { IllustrationImage, IllustrationOptions } from '../codemirror/illustrations';
import { createDocumentView } from '../codemirror/view';

const image = { src: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', width: 1, height: 1 };
let editor: ReturnType<typeof createDocumentView>;

function open(content: string, options: Partial<IllustrationOptions> = {}) {
  editor = createDocumentView(document.body, content, {
    markdown: true,
    large: false,
    illustrations: {
      render: true,
      peek: () => image,
      load: async () => image,
      drop: () => false,
      preview() {},
      ...options
    }
  });
}

afterEach(() => editor.destroy());

function captions() {
  return [...document.querySelectorAll('figure img')].map(img => img.getAttribute('alt'));
}

it('在插图前粘贴多段时保留缩略图，选区触及行首或行尾时只显示相应原文', () => {
  const first = '![山](entry:mountain)';
  const second = '![河](entry:river)';
  const raw = `序\n${first}\n桥\n${second}\n尾`;
  open(raw);
  expect(captions()).toEqual(['山', '河']);
  const mountain = document.querySelector('img[alt="山"]');
  const prefix = '卷首\n夜深了。\n';
  editor.dispatch({ changes: { from: 0, insert: prefix }, selection: { anchor: 0 } });
  expect(document.querySelector('img[alt="山"]')).toBe(mountain);

  const { doc } = editor.getState();
  const a = doc.line(4);
  const b = doc.line(6);
  editor.dispatch({ selection: { anchor: a.from } });
  expect(captions()).toEqual(['河']);
  expect(document.body.textContent).toContain(first);
  editor.dispatch({ selection: { anchor: b.from, head: a.to } });
  expect(captions()).toEqual([]);
  expect(document.body.textContent).toContain(second);
  editor.dispatch({ selection: { anchor: b.to } });
  expect(captions()).toEqual(['山']);
  editor.dispatch({ selection: { anchor: doc.length } });
  expect(captions()).toEqual(['山', '河']);
  expect(editor.getState().doc.toString()).toBe(prefix + raw);
});

it('删除换行使插图与正文合行，撤销、重做和重新分行时跟随正文恢复', () => {
  const raw = '序\n![海](entry:sea)\n尾';
  open(raw);
  expect(captions()).toEqual(['海']);
  editor.dispatch({ changes: { from: 1, to: 2 } });
  expect(captions()).toEqual([]);
  expect(document.body.textContent).toContain('序![海](entry:sea)');
  expect(editor.undo()).toBe(true);
  expect(captions()).toEqual(['海']);
  expect(editor.redo()).toBe(true);
  expect(captions()).toEqual([]);
  editor.dispatch({ changes: { from: 1, insert: '\n' } });
  expect(captions()).toEqual(['海']);
  expect(editor.getState().doc.toString()).toBe(raw);
});

it('在相邻插图的行尾和行首加字，两行都改回原文，撤销后各恢复一张图', () => {
  open('序\n![山](entry:mountain)\n![江](entry:river)');
  const { doc } = editor.getState();
  editor.dispatch({
    changes: [
      { from: doc.line(2).to, insert: '巅' },
      { from: doc.line(3).from, insert: '大' }
    ]
  });
  expect(captions()).toEqual([]);
  expect(document.body.textContent).toContain('![山](entry:mountain)巅');
  expect(document.body.textContent).toContain('大![江](entry:river)');
  expect(editor.undo()).toBe(true);
  expect(captions()).toEqual(['山', '江']);
});

it('一次编辑中改写同一行的图名与引用、在另一处粘贴多张图，插图不丢失也不重复', () => {
  const raw = '序\n![旧图](entry:old)\n![原图](entry:keep)\n尾';
  open(raw, { peek: id => (id === 'old' ? { error: '插图已失效' } : image) });
  expect(document.body.textContent).toContain('插图已失效');
  editor.dispatch({
    changes: [
      { from: raw.indexOf('旧图'), to: raw.indexOf('旧图') + 2, insert: '归舟' },
      { from: raw.indexOf('old'), to: raw.indexOf('old') + 3, insert: 'boat' },
      { from: raw.length, insert: '\n![桥](entry:bridge)\n![城](entry:city)' }
    ]
  });
  expect(captions()).toEqual(['归舟', '原图', '桥', '城']);
  expect(document.body.textContent).not.toContain('插图已失效');
});

it('一张图的读取完成后，同一图片的各处引用都更新，已显示的其他图片不重建', async () => {
  const pending = Promise.withResolvers<IllustrationImage>();
  const images = new Map([['mountain', image]]);
  open('序\n![山](entry:mountain)\n![渡口](entry:river)\n![下游](entry:river)', {
    peek: id => images.get(id),
    load: () => pending.promise
  });
  const mountain = document.querySelector('img[alt="山"]');
  expect(mountain).not.toBeNull();
  expect(document.querySelectorAll('figure img')).toHaveLength(1);

  images.set('river', image);
  pending.resolve(image);
  await pending.promise;
  expect(document.querySelectorAll('figure img')).toHaveLength(3);
  expect(document.querySelector('img[alt="山"]')).toBe(mountain);
});

it('图片移入回收站后旧读取不能覆盖提示，光标停在原文时恢复图片，离开后才显示', async () => {
  const pending = Promise.withResolvers<IllustrationImage>();
  let current: IllustrationImage | undefined;
  const raw = '![山](entry:mountain)';
  open(`序\n${raw}`, { peek: () => current, load: () => pending.promise });
  expect(document.querySelector('figure')).not.toBeNull();
  expect(captions()).toEqual([]);

  current = { error: '图片在回收站中' };
  editor.reloadIllustrations();
  const missing = document.querySelector('figure');
  expect(missing?.textContent).toBe('图片在回收站中：山');
  pending.resolve(image);
  await pending.promise;
  expect(document.querySelector('figure')).toBe(missing);

  editor.dispatch({ selection: { anchor: editor.getState().doc.length } });
  current = image;
  editor.reloadIllustrations();
  expect(document.body.textContent).toContain(raw);
  expect(document.querySelector('figure')).toBeNull();
  editor.dispatch({ selection: { anchor: 0 } });
  expect(captions()).toEqual(['山']);
  current = { error: '插图已失效' };
  editor.reloadIllustrations();
  expect(document.querySelector('figure')?.textContent).toBe('插图已失效：山');
});

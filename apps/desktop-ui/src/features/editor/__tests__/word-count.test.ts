import { createPinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it } from 'vitest';

import type { Entry } from '@chaptale/creation/contracts';
import {
  countDocumentBlock,
  countDocumentCharacters,
  countDocumentStats,
  countDocumentWords,
  pickWordCount,
  stripMarkdownForCount
} from '@chaptale/creation/text';

import { useCreationStore } from '@/features/creation';
import { useSettingsStore } from '@/features/settings';

import { useActiveWordStats } from '../active-word-stats';
import { DocumentBuffer } from '../codemirror/document-buffer';
import { useEditorStore } from '../store';
import {
  computeDirectoryTotals,
  computeFolderSubtotal,
  computeWorkTotals,
  formatWordCount,
  formatWordDelta
} from '../word-count';

function entry(fields: Partial<Entry> & Pick<Entry, 'id'>): Entry {
  return {
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: fields.id,
    position: 0,
    format: 'markdown',
    fileName: null,
    wordCount: 0,
    charCount: 0,
    revisionId: 'rev-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...fields
  };
}

describe('正文双口径字数统计', () => {
  it('按产品确认口径计算中英数与标点混合示例', () => {
    const sample = '“林深，2026年了。”Alice说。';
    expect(countDocumentStats(sample, 'txt')).toEqual({
      words: 12,
      characters: 19,
      wordsWithoutPunctuation: 7,
      paragraphs: 1
    });
    expect(countDocumentWords(sample, 'txt')).toBe(12);
    expect(countDocumentCharacters(sample, 'txt')).toBe(19);
  });

  it('覆盖空文本、空白、纯标点、中日韩文字与代理对汉字', () => {
    expect(countDocumentStats('', 'txt')).toEqual({
      words: 0,
      characters: 0,
      wordsWithoutPunctuation: 0,
      paragraphs: 0
    });
    expect(countDocumentStats('   \t\n\r\n  ', 'txt')).toEqual({
      words: 0,
      characters: 0,
      wordsWithoutPunctuation: 0,
      paragraphs: 0
    });
    expect(countDocumentStats('  \n，。!?', 'txt')).toEqual({
      words: 4,
      characters: 4,
      wordsWithoutPunctuation: 0,
      paragraphs: 1
    });
    // Alice(1) 望向(2) Bob(1) 的(1) 3D(1) 模型(2) 。(1) = 9
    expect(countDocumentStats('Alice望向Bob的3D模型。', 'txt')).toEqual({
      words: 9,
      characters: 16,
      wordsWithoutPunctuation: 8,
      paragraphs: 1
    });
    // 日文假名、韩文与代理对扩展汉字均逐字计 1
    expect(countDocumentStats('あいうアイウ한글𠮷', 'txt')).toEqual({
      words: 9,
      characters: 9,
      wordsWithoutPunctuation: 9,
      paragraphs: 1
    });
  });

  it('Markdown 格式剥离常见排版语法，同时保留正文与特殊尖括号内容', () => {
    const markdown = [
      '# 第一章 序幕',
      '',
      '> **加粗**与*斜体*，还有~~删除~~和`code_1`',
      '',
      '- [x] 完成[链接文本](https://example.com/a/b)和![忽略图](https://example.com/x.png)',
      '1. <系统提示>：请检查 <span>正文</span> 与 3 * 4 * 5 和 foo_bar_baz',
      '',
      '---',
      '——破折号还在',
      '![插图说明](entry:img-1)',
      '```ts',
      'const n = 42;',
      '```',
      '| 角色 | 状态 |',
      '| --- | --- |',
      '| 林深 | 在线 |',
      '\\*转义星号\\*'
    ].join('\n');

    const stripped = stripMarkdownForCount(markdown);
    expect(stripped).not.toContain('https://example.com');
    expect(stripped).not.toContain('忽略图');
    expect(stripped).not.toContain('<span>');
    expect(stripped).not.toContain('entry:img-1');
    expect(stripped).not.toContain('---');
    expect(stripped).toContain('第一章 序幕');
    expect(stripped).toContain('加粗与斜体，还有删除和code_1');
    expect(stripped).toContain('链接文本');
    expect(stripped).toContain('<系统提示>');
    expect(stripped).toContain('3 * 4 * 5');
    expect(stripped).toContain('foo_bar_baz');
    expect(stripped).toContain('——破折号还在');
    expect(stripped).toContain('const n = 42;');
    expect(stripped).toContain('*转义星号*');

    const mdStats = countDocumentStats('## **林深** [回家](https://example.com)\n\n![说明](entry:a1)', 'markdown');
    expect(mdStats).toEqual({
      words: 4,
      characters: 4,
      wordsWithoutPunctuation: 4,
      paragraphs: 1
    });
  });

  it('跨块代码围栏保留原字符和长度，短标记和另一种标记不能提前关闭', () => {
    const first = countDocumentBlock('标题\n~~~~js', 'markdown', null);
    const middle = countDocumentBlock('~~~\n```\n# Alice\n![图](entry:img)', 'markdown', first.fence);
    const last = countDocumentBlock('~~~~~\n# 结尾', 'markdown', middle.fence);

    expect(first.stats).toEqual({ words: 2, characters: 2, wordsWithoutPunctuation: 2, paragraphs: 1 });
    expect(middle.stats).toEqual({ words: 8, characters: 12, wordsWithoutPunctuation: 1, paragraphs: 3 });
    expect(last.stats).toEqual({ words: 2, characters: 2, wordsWithoutPunctuation: 2, paragraphs: 1 });
    expect(last.fence).toBeNull();
  });

  it('TXT 格式不剥离 Markdown 符号，仅排除 Chaptale 插图独占行', () => {
    const content = '# **林深**\n![插图](entry:img-1)';
    expect(countDocumentStats(content, 'txt')).toEqual({
      words: 7,
      characters: 7,
      wordsWithoutPunctuation: 2,
      paragraphs: 1
    });
  });

  it('pickWordCount 按口径从元数据或明细取值', () => {
    expect(pickWordCount({ wordCount: 12, charCount: 19 }, 'words')).toBe(12);
    expect(pickWordCount({ wordCount: 12, charCount: 19 }, 'characters')).toBe(19);
    expect(pickWordCount({ words: 12, characters: 19 }, 'words')).toBe(12);
    expect(pickWordCount({ words: 12, characters: 19 }, 'characters')).toBe(19);
  });
});

describe('目录小计、全书汇总与展示格式', () => {
  const entries: Entry[] = [
    entry({ id: 'vol-1', kind: 'directory', title: '第一卷', format: null }),
    entry({ id: 'arc-1', kind: 'directory', parentId: 'vol-1', title: '上篇', format: null }),
    entry({ id: 'ch-1', parentId: 'arc-1', title: '第一章', wordCount: 1000, charCount: 1200 }),
    entry({ id: 'ch-2', parentId: 'vol-1', title: '第二章', wordCount: 2500, charCount: 2800 }),
    entry({ id: 'epilogue', parentId: null, title: '尾声', wordCount: 500, charCount: 600 }),
    entry({ id: 'empty-dir', kind: 'directory', title: '空卷', format: null }),
    entry({ id: 'res-dir', section: 'resource', kind: 'directory', title: '设定集', format: null }),
    entry({ id: 'res-1', section: 'resource', parentId: 'res-dir', title: '林深', wordCount: 300, charCount: 360 }),
    entry({ id: 'img-dir', section: 'resource', kind: 'directory', title: '参考图', format: null }),
    entry({
      id: 'img-1',
      section: 'resource',
      parentId: 'img-dir',
      kind: 'file',
      title: '地图',
      format: null,
      fileName: 'map.png'
    })
  ];

  it('逐级累加目录子孙文档字数，忽略空目录和纯附件目录，并实时纳入未保存标签', () => {
    const totals = computeDirectoryTotals(entries, 'words');
    expect(totals.get('arc-1')).toBe(1000);
    expect(totals.get('vol-1')).toBe(3500);
    expect(totals.get('res-dir')).toBe(300);
    expect(totals.has('empty-dir')).toBe(false);
    expect(totals.has('img-dir')).toBe(false);

    const charTotals = computeDirectoryTotals(entries, 'characters', [
      {
        id: 'ch-1',
        status: 'ready',
        stats: { words: 1100, characters: 1500, wordsWithoutPunctuation: 900, paragraphs: 10 }
      }
    ]);
    expect(charTotals.get('arc-1')).toBe(1500);
    expect(charTotals.get('vol-1')).toBe(4300);
  });

  it('汇总全书文稿与资料区总字数及当前文档所在目录小计', () => {
    const openTabs = [
      {
        id: 'ch-2',
        status: 'ready' as const,
        stats: { words: 2600, characters: 2950, wordsWithoutPunctuation: 2400, paragraphs: 20 }
      }
    ];
    expect(computeWorkTotals(entries, 'words', openTabs)).toEqual({
      manuscript: 4100,
      manuscriptDocs: 3,
      resource: 300,
      resourceDocs: 1
    });
    expect(computeWorkTotals(entries, 'characters', openTabs)).toEqual({
      manuscript: 4750,
      manuscriptDocs: 3,
      resource: 360,
      resourceDocs: 1
    });
    expect(computeFolderSubtotal(entries, 'ch-1', 'words', openTabs)).toEqual({
      id: 'arc-1',
      title: '上篇',
      count: 1000
    });
    expect(computeFolderSubtotal(entries, 'epilogue', 'words', openTabs)).toBeNull();
  });

  it('千分位与增减差值格式正确', () => {
    expect(formatWordCount(0)).toBe('0');
    expect(formatWordCount(123456)).toBe('123,456');
    expect(formatWordDelta(3200)).toBe('+3,200');
    expect(formatWordDelta(-45)).toBe('-45');
    expect(formatWordDelta(0)).toBe('0');
  });
});

describe('编辑模式选区与格式切换实时字数同步', () => {
  afterEach(() => {
    delete window.chaptaleDesktop;
  });

  it('选中正文片段实时计算选区字数，切换 Markdown/TXT 格式重算正文统计', () => {
    setActivePinia(createPinia());
    useSettingsStore().state = {
      settings: {
        version: 1,
        theme: 'light',
        checkUpdatesOnStartup: false,
        editor: { autoSave: false, wordCountMode: 'words' }
      },
      paths: { rootDir: 'root', settingsPath: 'settings.json' }
    };
    const creation = useCreationStore();
    creation.works = [{ id: 'w1', title: '长夜行', kind: 'novel', createdAt: 1, updatedAt: 2 }];
    creation.state.activeWorkId = 'w1';
    creation.libraryOpen = false;
    const raw = '# **林深**\n“2026年了。”Alice说。';
    const docEntry = entry({ id: 'ch-1', title: '第一章', format: 'markdown', wordCount: 11, charCount: 18 });
    creation.entries = [docEntry];
    const view = creation.viewFor('w1');
    view.groups = [
      { tabs: [{ documentId: 'ch-1', anchor: 0, head: 0, scrollTop: 0, scrollLeft: 0 }], activeDocumentId: 'ch-1' }
    ];
    view.activeGroup = 0;

    const editor = useEditorStore();
    editor.tabs = [
      {
        id: 'ch-1',
        workId: 'w1',
        title: '第一章',
        format: 'markdown',
        attributes: null,
        document: { ...docEntry, kind: 'document', format: 'markdown', content: raw, attributes: null },
        status: 'ready',
        error: '',
        dirty: false,
        saving: false,
        saveError: '',
        recoveryError: '',
        draftVersion: null,
        recovery: null,
        conflict: null,
        stats: countDocumentStats(raw, 'markdown'),
        generation: 1
      }
    ];
    const buffer = new DocumentBuffer(raw);
    editor.updateBuffer('ch-1', buffer);

    const activeStats = useActiveWordStats();
    // Markdown 剥离 # ** ** 后正文为 "林深\n“2026年了。”Alice说。" -> 林深(2) + “(1) 2026(1) 年(1) 了(1) 。(1) ”(1) Alice(1) 说(1) 。(1) = 11
    expect(activeStats.value?.count).toBe(11);
    expect(activeStats.value?.selection).toBeNull();

    // 选中第一行 "# **林深**"，Markdown 模式下剥离标记计 2 字
    editor.rememberView('w1', 'ch-1', { anchor: 0, head: 8, scrollTop: 0, scrollLeft: 0 }, 0);
    expect(activeStats.value?.selection?.count).toBe(2);

    // 切换格式为 TXT 后，不剥离 Markdown 符号，选区与全文同步重算
    editor.updateMetadata('ch-1', { format: 'txt' });
    expect(activeStats.value?.selection?.count).toBe(7);
    expect(activeStats.value?.count).toBe(16);
  });
});

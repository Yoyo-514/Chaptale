import { expect, test } from '@playwright/test';

import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';

import { Workbench } from './fixtures/workbench';

test('全作品搜索按当前输入定位正文，并从事件结果打开资料', async () => {
  const bench = await Workbench.start('work-search');
  try {
    const { page } = bench;
    await expect(page.getByRole('heading', { name: '作品库', exact: true })).toBeVisible();
    await page.evaluate(async () => {
      const api = (window as typeof window & { chaptaleDesktop: ChaptaleDesktopApi }).chaptaleDesktop.creation;
      const work = await api.request('createWork', { commandId: crypto.randomUUID(), title: '渡口', kind: 'novel' });
      if (!work.ok) throw Error(work.error.message);
      const workId = work.value.id;
      const chapter = await api.request('createEntry', {
        commandId: crypto.randomUUID(),
        workId,
        section: 'manuscript',
        kind: 'document',
        format: 'txt',
        parentId: null,
        title: '归舟',
        content: '岸上无人。'
      });
      if (!chapter.ok) throw Error(chapter.error.message);
      const person = await api.request('createEntry', {
        commandId: crypto.randomUUID(),
        workId,
        section: 'resource',
        kind: 'document',
        format: 'txt',
        parentId: null,
        title: '舟子',
        content: '渡船人。'
      });
      if (!person.ok) throw Error(person.error.message);
      const record = await api.request('createRecord', {
        commandId: crypto.randomUUID(),
        workId,
        resourceIds: [person.value.id],
        text: '渡船停航',
        storyTime: '',
        placement: { kind: 'opening' },
        source: { kind: 'author' }
      });
      if (!record.ok) throw Error(record.error.message);
    });
    await page.getByRole('button', { name: '渡口', exact: true }).click();
    await page.getByRole('treeitem', { name: '归舟', exact: true }).click();
    const body = page.getByRole('textbox', { name: '文档正文', exact: true });
    await body.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('归来');
    await page.keyboard.press('Shift+Home');
    // 字母写成大写，和真实键盘按住 Shift 时的按键值一致；写成小写 f，编辑器会当成 Ctrl+F，顺带打开文档内查找。
    await page.keyboard.press('Control+Shift+F');
    const query = page.getByRole('textbox', { name: '搜索当前作品' });
    await expect(query).toHaveValue('归来');
    const panel = page.getByRole('complementary', { name: '全作品搜索' });
    await expect(panel.getByRole('status')).toHaveText('1 篇文档中有 1 个结果');
    await panel.getByRole('button', { name: /2.*归来/ }).click();
    await expect(body).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('归来');
    await query.fill('停航');
    await expect(panel.getByRole('status')).toHaveText('1 条记录中有 1 个结果');
    await panel.getByRole('button', { name: /渡船停航/ }).click();
    const story = page.getByRole('region', { name: '关系与事件', exact: true });
    await expect(story.getByText('渡船停航', { exact: true })).toBeVisible();
    await expect(story.getByRole('listitem').filter({ hasText: '渡船停航' })).toBeFocused();
  } finally {
    await bench.dispose(true);
  }
});

test('全作品替换先保存当前输入，保留划掉的一处，撤销后回到替换前', async () => {
  const bench = await Workbench.start('work-replace');
  try {
    const { page } = bench;
    await expect(page.getByRole('heading', { name: '作品库', exact: true })).toBeVisible();
    const ids = await page.evaluate(async () => {
      const api = (window as typeof window & { chaptaleDesktop: ChaptaleDesktopApi }).chaptaleDesktop.creation;
      const work = await api.request('createWork', { commandId: crypto.randomUUID(), title: '雨夜', kind: 'novel' });
      if (!work.ok) throw Error(work.error.message);
      const create = async (title: string, content: string) => {
        const entry = await api.request('createEntry', {
          commandId: crypto.randomUUID(),
          workId: work.value.id,
          section: 'manuscript',
          kind: 'document',
          format: 'txt',
          parentId: null,
          title,
          content
        });
        if (!entry.ok) throw Error(entry.error.message);
        return entry.value.id;
      };
      return {
        workId: work.value.id,
        first: await create('第一章', '沈霁出城。\n沈霁到渡口。'),
        second: await create('第二章', '沈霁回头。')
      };
    });
    const saved = (documentId: string) =>
      page.evaluate(
        async input => {
          const api = (window as typeof window & { chaptaleDesktop: ChaptaleDesktopApi }).chaptaleDesktop.creation;
          const document = await api.request('readDocument', input);
          if (!document.ok) throw Error(document.error.message);
          return document.value.content;
        },
        { workId: ids.workId, documentId }
      );

    await page.getByRole('button', { name: '雨夜', exact: true }).click();
    await page.getByRole('treeitem', { name: '第二章', exact: true }).click();
    const body = page.getByRole('textbox', { name: '文档正文', exact: true });
    await body.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('沈霁停步。');

    await page.keyboard.press('Control+Shift+H');
    const panel = page.getByRole('complementary', { name: '全作品搜索' });
    await panel.getByRole('textbox', { name: '搜索当前作品' }).fill('沈霁');
    await panel.getByRole('textbox', { name: '替换为' }).fill('林霁');
    await expect(panel.getByRole('status')).toHaveText('2 篇文档中有 4 个结果');
    await panel.getByRole('button', { name: '这一处保持原文' }).nth(1).click();
    await expect(panel.getByRole('button', { name: '恢复替换这一处' })).toHaveAttribute('aria-pressed', 'true');
    // 点开另一篇文稿查看命中，划掉的记号仍然保留。
    await panel.getByRole('button', { name: /出城/ }).click();
    await expect(page.getByRole('tab', { name: '第一章', exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: '恢复替换这一处' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: '第二章（未保存）', exact: true }).click();

    await panel.getByRole('button', { name: '全部替换', exact: true }).click();
    const dialog = page.getByRole('alertdialog', { name: '替换全部 3 处？' });
    await dialog.getByRole('button', { name: '保存并替换', exact: true }).click();
    await expect(panel.getByText('已替换 3 处', { exact: true })).toBeVisible();
    await expect(body).toHaveText('林霁回头。\n林霁停步。', { useInnerText: true });
    expect(await saved(ids.first)).toBe('林霁出城。\n沈霁到渡口。');

    await panel.getByRole('button', { name: '撤销上次替换', exact: true }).click();
    await expect(panel.getByText('已撤销上次替换', { exact: true })).toBeVisible();
    await expect(body).toHaveText('沈霁回头。\n沈霁停步。', { useInnerText: true });
    expect(await saved(ids.first)).toBe('沈霁出城。\n沈霁到渡口。');
  } finally {
    await bench.dispose(true);
  }
});

test('查找与全作品搜索的定位：屏幕外的匹配滚到中间，屏幕内的不挪动', async () => {
  const bench = await Workbench.start('find-reveal');
  try {
    const { page } = bench;
    await expect(page.getByRole('heading', { name: '作品库', exact: true })).toBeVisible();
    await page.evaluate(async () => {
      const api = (window as typeof window & { chaptaleDesktop: ChaptaleDesktopApi }).chaptaleDesktop.creation;
      const work = await api.request('createWork', { commandId: crypto.randomUUID(), title: '守夜', kind: 'novel' });
      if (!work.ok) throw Error(work.error.message);
      const workId = work.value.id;
      const create = async (section: 'manuscript' | 'resource', title: string, content: string) => {
        const entry = await api.request('createEntry', {
          commandId: crypto.randomUUID(),
          workId,
          section,
          kind: 'document',
          format: 'txt',
          parentId: null,
          title,
          content
        });
        if (!entry.ok) throw Error(entry.error.message);
        return entry.value.id;
      };
      // 160 段：第 3、100、102 段写到灯塔，第 60 段写到渡口。
      const marked: Record<number, string> = {
        3: '远处的灯塔亮了。',
        60: '船到渡口。',
        100: '灯塔又亮了。',
        102: '灯塔第三次亮了。'
      };
      const lines = Array.from({ length: 160 }, (_, index) => marked[index + 1] ?? `第 ${index + 1} 段，风很大。`);
      await create('manuscript', '长夜', lines.join('\n'));
      const keeper = await create('resource', '守塔人', '看守灯塔的人。');
      for (let round = 1; round <= 40; round++) {
        const record = await api.request('createRecord', {
          commandId: crypto.randomUUID(),
          workId,
          resourceIds: [keeper],
          text: round === 20 ? '巡夜时灯火熄灭' : `第 ${round} 次巡夜`,
          storyTime: '',
          placement: { kind: 'opening' },
          source: { kind: 'author' }
        });
        if (!record.ok) throw Error(record.error.message);
      }
    });
    // 目标中线偏离滚动区中线的距离占滚动区高度的比例，看上去居中即可，允许一成以内的偏差（查找面板打开时，
    // 编辑器在面板下方的区域里居中）。目标取查找的当前匹配、正文选区或获得焦点的资料行。
    const offCenter = (target: 'match' | 'selection' | 'focus') =>
      page.evaluate(kind => {
        const box =
          kind === 'match'
            ? document.querySelector('.cm-searchMatch-selected')!.getBoundingClientRect()
            : kind === 'selection'
              ? getSelection()!.getRangeAt(0).getBoundingClientRect()
              : document.activeElement!.getBoundingClientRect();
        const scroller =
          kind === 'focus'
            ? document.activeElement!.closest('[data-slot="app-scroll-area-viewport"]')!
            : document.querySelector('.cm-scroller')!;
        const area = scroller.getBoundingClientRect();
        return Math.abs(box.top + box.bottom - area.top - area.bottom) / 2 / area.height;
      }, target);
    const scrollTop = () => page.locator('.cm-scroller').evaluate(element => element.scrollTop);
    const settled = () =>
      page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

    await page.getByRole('button', { name: '守夜', exact: true }).click();
    await page.getByRole('treeitem', { name: '长夜', exact: true }).click();
    const body = page.getByRole('textbox', { name: '文档正文', exact: true });
    await body.click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.press('Control+f');
    const find = page.getByRole('textbox', { name: '查找', exact: true });
    await find.fill('灯塔');
    // 第一处就在屏幕里：选中它，不滚动。
    await find.press('Enter');
    await expect(page.locator('.cm-searchMatch-selected')).toHaveText('灯塔');
    await settled();
    expect(await scrollTop()).toBe(0);
    // 第二处在屏幕外：滚到编辑区中间。
    await find.press('Enter');
    await expect.poll(() => offCenter('match')).toBeLessThan(0.1);
    // 第三处就在下面两段，已经显示：位置不动。
    const before = await scrollTop();
    await find.press('Enter');
    await expect(page.locator('.cm-searchMatch-selected')).toBeInViewport();
    await settled();
    expect(await scrollTop()).toBe(before);
    await find.press('Escape');

    // 全作品搜索打开屏幕外的一处，同样滚到中间。
    await page.keyboard.press('Control+Shift+F');
    const panel = page.getByRole('complementary', { name: '全作品搜索' });
    await panel.getByRole('textbox', { name: '搜索当前作品' }).fill('渡口');
    await panel.getByRole('button', { name: /60.*渡口/ }).click();
    await expect(body).toBeFocused();
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('渡口');
    await expect.poll(() => offCenter('selection')).toBeLessThan(0.1);

    // 资料页里屏幕外的事件也滚到中间。
    await panel.getByRole('textbox', { name: '搜索当前作品' }).fill('熄灭');
    await panel.getByRole('button', { name: /巡夜时灯火熄灭/ }).click();
    const story = page.getByRole('region', { name: '关系与事件', exact: true });
    await expect(story.getByRole('listitem').filter({ hasText: '巡夜时灯火熄灭' })).toBeFocused();
    await expect.poll(() => offCenter('focus')).toBeLessThan(0.1);
  } finally {
    await bench.dispose(true);
  }
});

import { expect, test, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { Workbench } from './fixtures/workbench';

const title = '雨夜来信：人物动机、旧案线索和渡口重逢的第三版讨论记录';
const sideTitle = '林婉番外';

async function menu(page: Page, group: string, item: string) {
  await page.getByRole('menubar').getByRole('menuitem', { name: group, exact: true }).click();
  await page.getByRole('menu').getByText(item, { exact: true }).click();
}

/**
 * 30 轮的长会话：第 5、27 轮回复和第 18 轮的一问一答提到林婉，第 12 轮只在选区原文里提到；
 * 第 30 轮有两个分支，先写的旧分支回复提到林婉，显示的是后写的分支。另一条会话只有标题提到林婉。
 */
async function seed(workbench: Workbench) {
  const { page } = workbench;
  const workId = await page.evaluate(async () => {
    const works = await window.chaptaleDesktop.creation.request('listWorks', {});
    if (!works.ok) throw new Error(works.error.message);
    return works.value[0]!.id;
  });
  const state = await page.evaluate(async () => {
    const client = window.chaptaleDesktop.agentHost;
    await client.request('saveProvider', {
      id: 'search-offline',
      apiKey: 'offline-test-key',
      config: {
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        models: [{ id: 'offline', name: '离线模型', contextWindow: 100000, maxTokens: 512 }]
      }
    });
    return client.request('state', undefined);
  });
  const context = {
    workId,
    entryId: 'seed-document',
    title: '序章',
    section: 'manuscript',
    selection: '林婉站在桥上，看着河灯。'
  };
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      String.raw`
      import { SessionManager } from '@earendil-works/pi-coding-agent';
      const [cwd, dir, instructions, title, sideTitle, context] = process.argv.slice(1);
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input:0,output:0,cacheRead:0,cacheWrite:0,total:0} };
      const filler = '\n\n' + '核对场景、人物动作与对白。'.repeat(16);
      const ask = (session, text) => session.appendMessage({ role:'user', content:text, timestamp:Date.now() });
      const reply = (session, text) => session.appendMessage({ role:'assistant', content:[{type:'text',text}], api:'openai-completions', provider:'search-offline', model:'offline', stopReason:'stop', usage, timestamp:Date.now() });
      const start = name => {
        const session = SessionManager.create(cwd, dir);
        session.appendSessionInfo(name);
        session.appendModelChange('search-offline', 'offline');
        session.appendThinkingLevelChange('off');
        session.appendCustomEntry('chaptale-agent-instructions', { entries: JSON.parse(instructions) });
        session.appendCustomEntry('chaptale-edit-mode', { mode: 'discuss' });
        return session;
      };
      const selection = JSON.parse(context).selection;
      const quoted = '<editor_context>\n<!--' + context + '-->\n当前打开：文稿《序章》（entryId: seed-document）\n选中原文：\n' + selection + '\n</editor_context>\n\n';
      const session = start(title);
      for (let i = 1; i <= 29; i++) {
        ask(session, i === 12 ? quoted + '作者消息 12：润色这段' : i === 18 ? '作者消息 18：让林婉回头' : '作者消息 ' + i);
        reply(session, ({ 5: '林婉推开木门', 18: '林婉没有回头', 27: '林婉把信藏进袖口' }[i] ?? '助手回复 ' + i) + filler);
      }
      const fork = session.getLeafId();
      ask(session, '让她在桥上等');
      reply(session, '旧分支：林婉在雨里等' + filler);
      session.branch(fork);
      ask(session, '让她去渡口');
      reply(session, '助手回复 30' + filler);
      const side = start(sideTitle);
      ask(side, '作者消息 1');
      reply(side, '助手回复 1');
    `,
      workbench.home,
      path.join(workbench.home, '.chaptale', 'creation', 'sessions', workId),
      JSON.stringify(state.settings.defaultInstructions),
      title,
      sideTitle,
      JSON.stringify(context)
    ],
    { cwd: path.resolve('apps/desktop') }
  );
}

test('搜索历史消息：定位命中并逐条查看，选区命中展开引用，另一分支只读查看后可以切过去', async () => {
  test.setTimeout(90_000);
  const workbench = await Workbench.start('session-search');
  const { page } = workbench;
  page.setDefaultTimeout(10000);
  try {
    await workbench.application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1024, 768));
    await workbench.createWork('雨夜');
    await expect(page.getByRole('complementary', { name: '作品导航' })).toBeVisible();
    await seed(workbench);

    const query = page.getByRole('searchbox', { name: '搜索会话' });
    const summary = page.locator('.session-search-summary');
    const hits = page.getByRole('list', { name: `${title}中的命中消息` }).locator('.session-hit');
    const hit = (text: string) => hits.filter({ hasText: text });
    const bar = page.getByRole('search', { name: '会话内搜索' });
    const count = bar.getByRole('status');
    const viewport = page.locator('.agent-message-scroll');
    // 所有命中与正在查看的那条消息里的命中分两种高亮。
    const highlighted = (kind: 'search-hit' | 'search-hit-current') =>
      page.evaluate(name => [...(CSS.highlights.get(name) ?? [])].map(range => (range as Range).toString()), kind);
    // 正在查看的那处关键词偏离会话视口中线的距离占视口高度的比例，看上去居中即可。
    const offCenter = () =>
      page.evaluate(() => {
        const area = document.querySelector('.agent-message-scroll')!.getBoundingClientRect();
        const box = [...(CSS.highlights.get('search-hit-current') ?? [])]
          .map(range => (range as Range).getBoundingClientRect())
          .find(rect => rect.height);
        return box ? Math.abs(box.top + box.bottom - area.top - area.bottom) / 2 / area.height : Infinity;
      });
    const scrollTop = () => viewport.evaluate(element => element.scrollTop);
    const settled = () =>
      page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const highlightsCleared = () =>
      page.evaluate(() => !CSS.highlights.has('search-hit') && !CSS.highlights.has('search-hit-current'));
    const lastReply = () =>
      page.evaluate(async name => {
        const state = await window.chaptaleDesktop.agentHost.request('state', undefined);
        return state.sessions.find(session => session.name === name)!.messages.at(-1)!.text;
      }, title);

    // 结果按会话列出，每个会话先列 3 条命中；只有标题命中的会话也在。
    await menu(page, '会话', '历史会话');
    await query.fill('林婉');
    await expect(summary).toHaveText('6 条消息命中');
    await expect(page.locator('.session-history-link').filter({ hasText: sideTitle })).toBeVisible();
    await expect(hits).toHaveCount(3);
    await expect(hit('站在桥上')).toHaveAccessibleName(/作者\s+选区/);
    await page.getByRole('button', { name: '还有 3 条' }).click();
    await expect(hits).toHaveCount(6);
    const results = page.getByRole('list', { name: `${title}中的命中消息` });
    await expect(results.getByText('共同历史')).toBeVisible();
    const oldVersion = results.getByRole('listitem').filter({ hasText: '消息版本 1/2' });
    await expect(oldVersion).toContainText('让她在桥上等');
    await expect(oldVersion.getByRole('button')).toHaveCount(1);

    // 打开会话，命中的关键词滚到视口中间；会话顶部的搜索栏按显示的分支计数，上一条、下一条首尾相接。
    await hit('让林婉回头').click();
    await expect(count).toHaveText('第 3/5 条');
    await expect(viewport.getByText('作者消息 18：让林婉回头', { exact: true })).toBeInViewport();
    await expect.poll(offCenter).toBeLessThan(0.1);
    await expect.poll(() => highlighted('search-hit-current')).toEqual(['林婉']);
    await expect.poll(() => highlighted('search-hit')).toContain('林婉');
    expect(new Set(await highlighted('search-hit'))).toEqual(new Set(['林婉']));
    // 下一条就在屏幕里：高亮移过去，位置不动。
    const top = await scrollTop();
    await bar.getByRole('button', { name: '下一条' }).click();
    await expect(count).toHaveText('第 4/5 条');
    await expect(viewport.getByText('林婉没有回头', { exact: true })).toBeInViewport();
    await settled();
    expect(await scrollTop()).toBe(top);
    await bar.getByRole('button', { name: '下一条' }).click();
    await expect(count).toHaveText('第 5/5 条');
    await expect(viewport.getByText('林婉把信藏进袖口', { exact: true })).toBeInViewport();
    await expect.poll(offCenter).toBeLessThan(0.1);
    await bar.getByRole('button', { name: '下一条' }).click();
    await expect(count).toHaveText('第 1/5 条');
    await expect(viewport.getByText('林婉推开木门', { exact: true })).toBeInViewport();
    await expect.poll(offCenter).toBeLessThan(0.1);
    await bar.getByRole('button', { name: '上一条' }).click();
    await expect(count).toHaveText('第 5/5 条');
    await expect.poll(offCenter).toBeLessThan(0.1);

    // 返回结果时搜索词、范围和展开状态都在；只在选区里命中时展开引用块。
    await bar.getByRole('button', { name: '返回结果' }).click();
    await expect(query).toHaveValue('林婉');
    await expect(page.getByRole('combobox', { name: '会话范围' })).toContainText('雨夜');
    await expect(hits).toHaveCount(6);
    await hit('站在桥上').click();
    await expect(count).toHaveText('第 2/5 条');
    const quote = viewport.locator('details.agent-editor-context');
    await expect(quote).toHaveAttribute('open', '');
    await expect(quote.getByText('林婉站在桥上，看着河灯。')).toBeInViewport();
    await expect.poll(offCenter).toBeLessThan(0.1);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get('search-hit-current') ?? [])].some(range =>
            range.startContainer.parentElement?.closest('.agent-editor-context-detail')
          )
        )
      )
      .toBe(true);

    // 命中在另一分支：标题写明所属会话，只读查看那条分支，会话显示的分支不变；搜索栏按这条分支计数。
    await bar.getByRole('button', { name: '返回结果' }).click();
    await hit('在雨里等').click();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    const caption = page.locator('.agent-branch-caption');
    await expect(caption).toContainText('另一分支，只读');
    await expect(caption).toContainText('消息版本 1/2');
    await expect(caption.getByTitle('让她在桥上等')).toBeVisible();
    await expect(count).toHaveText('第 6/6 条');
    await expect(viewport.getByText('旧分支：林婉在雨里等', { exact: true })).toBeInViewport();
    await expect(viewport.getByRole('button', { name: '编辑消息' })).toHaveCount(0);
    await expect(viewport.getByRole('button', { name: '上一分支' })).toHaveCount(0);
    await expect(viewport.getByRole('button', { name: '下一分支' })).toHaveCount(0);
    await expect.poll(() => highlighted('search-hit-current')).toEqual(['林婉']);
    await bar.getByRole('button', { name: '上一条' }).click();
    await expect(count).toHaveText('第 5/6 条');
    await expect(viewport.getByText('林婉把信藏进袖口', { exact: true })).toBeInViewport();
    await expect.poll(offCenter).toBeLessThan(0.1);
    // 这条消息两条分支都有，提示条仍写明这条分支分出来的那个版本。
    await expect(caption).toContainText('消息版本 1/2');
    await expect(caption.getByTitle('让她在桥上等')).toBeVisible();
    // 关闭搜索栏回到会话，会话仍在原来的分支上。
    await bar.getByRole('button', { name: '关闭搜索' }).click();
    await expect(caption).toHaveCount(0);
    await expect(bar).toHaveCount(0);
    await expect(page.getByRole('button', { name: '切换会话' })).toBeVisible();
    expect(await lastReply()).toMatch(/^助手回复 30/);

    // 切到这个分支：回到会话视图并定位到这条消息。
    await menu(page, '会话', '历史会话');
    await query.fill('林婉');
    await page.getByRole('button', { name: '还有 3 条' }).click();
    await hit('在雨里等').click();
    await expect(count).toHaveText('第 6/6 条');
    await caption.getByRole('button', { name: '切到这个分支' }).click();
    await expect(count).toHaveText('第 6/6 条');
    await expect(viewport.getByText('旧分支：林婉在雨里等', { exact: true })).toBeInViewport();
    await expect.poll(lastReply).toMatch(/^旧分支：林婉在雨里等/);

    // 关闭搜索栏清掉高亮；之后进入历史页是新的搜索。
    await bar.getByRole('button', { name: '关闭搜索' }).click();
    await expect(bar).toHaveCount(0);
    expect(await highlightsCleared()).toBe(true);
    await menu(page, '会话', '历史会话');
    await expect(query).toHaveValue('');

    // 切换会话同样清掉高亮。
    await query.fill('林婉');
    await hit('推开木门').click();
    await expect(count).toHaveText('第 1/6 条');
    await menu(page, '会话', '历史会话');
    await page.locator('.session-history-link').filter({ hasText: sideTitle }).click();
    await expect(page.locator('.agent-title-text')).toHaveText(sideTitle);
    await expect(bar).toHaveCount(0);
    expect(await highlightsCleared()).toBe(true);

    // 从消息下方切换版本后，返回同一份搜索结果，「当前」应移到新版本。
    await menu(page, '会话', '历史会话');
    await query.fill('让她');
    await expect(oldVersion.getByText('当前', { exact: true })).toBeVisible();
    await oldVersion.getByRole('button', { name: /让她在桥上等/ }).click();
    await viewport.getByText('让她在桥上等', { exact: true }).hover();
    await page.getByRole('button', { name: '下一分支' }).click();
    await expect(viewport.getByText('让她去渡口', { exact: true })).toBeVisible();
    await bar.getByRole('button', { name: '返回结果' }).click();
    await expect(query).toHaveValue('让她');
    const newVersion = results.getByRole('listitem').filter({ hasText: '消息版本 2/2' });
    await expect(newVersion.getByText('当前', { exact: true })).toBeVisible();
    await expect(oldVersion.getByText('当前', { exact: true })).toHaveCount(0);
  } finally {
    await workbench.dispose(false);
  }
});

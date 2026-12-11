import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Workbench } from './fixtures/workbench';

let workbench: Workbench;
let page: Page;
let outside: string;

// 1×1 PNG。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

async function menu(target: Page, group: string, item: string) {
  await target.getByRole('menubar').getByRole('menuitem', { name: group, exact: true }).click();
  await target.getByRole('menu').getByText(item, { exact: true }).click();
}

/** 仅替换下一次系统文件选择结果；缩略图生成、IPC 与落盘走真实链路。 */
async function pickAttachments(names: string[]) {
  const paths = names.map(name => path.join(outside, name));
  await workbench.application.evaluate(({ dialog }, selected) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: selected };
    };
  }, paths);
  await page.getByRole('button', { name: '添加附件', exact: true }).click();
}

test.beforeEach(async () => {
  workbench = await Workbench.start('chat-attachments');
  page = workbench.page;
  outside = await mkdtemp(path.join(tmpdir(), 'chaptale-chat-attachments-'));
});

test.afterEach(async () => {
  await workbench.dispose(test.info().status !== test.info().expectedStatus);
  await rm(outside, { recursive: true, force: true });
});

test('@ 引用未保存文稿与图片/文本附件：拦截纯文本读图、保存提示、发送与点击打开、重启保留和历史搜索命中', async () => {
  test.setTimeout(90_000);
  await writeFile(path.join(outside, 'scene.png'), png);
  await writeFile(path.join(outside, 'outline.txt'), '重要线索：旧渡口石碑刻着三月初九。', 'utf8');

  const requests: string[] = [];
  let markCaptured!: () => void;
  const captured = new Promise<void>(resolve => {
    markCaptured = resolve;
  });
  // 本地端点仅捕获发往模型的请求体并返回错误，不假造模型回复。
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '离线捕获结束' } }));
      markCaptured();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };

  try {
    await workbench.createWork('长夜行');
    await expect(page.getByRole('complementary', { name: '作品导航' })).toBeVisible();

    // 第一回保持未保存，第二回已保存并作为当前激活标签，确保未保存检查覆盖被 @ 引用的非当前文档。
    await workbench.createDocument('第一回', '江边起雾，船影渐近。', false);
    await expect(page.getByRole('tab', { name: '第一回（未保存）', exact: true })).toBeVisible();
    await workbench.createDocument('第二回', '渡口灯火微明。', true);
    await expect(page.getByRole('tab', { name: '第二回', exact: true })).toHaveAttribute('aria-selected', 'true');

    await page.evaluate(async localPort => {
      await window.chaptaleDesktop.agentHost.request('saveProvider', {
        id: 'attachments-offline',
        apiKey: 'offline-local',
        config: {
          baseUrl: `http://127.0.0.1:${localPort}/v1`,
          api: 'openai-completions',
          models: [
            {
              id: 'text-only',
              name: '纯文本模型',
              input: ['text'],
              contextWindow: 8192,
              maxTokens: 512
            },
            {
              id: 'vision-model',
              name: '读图模型',
              input: ['text', 'image'],
              contextWindow: 8192,
              maxTokens: 512
            }
          ]
        }
      });
    }, port);

    await menu(page, '会话', '新建会话');
    await page.getByLabel('会话模型', { exact: true }).click();
    await expect(page.getByRole('option', { name: '读图模型', exact: true })).toContainText('图片');
    await page.getByRole('option', { name: '纯文本模型', exact: true }).click();

    // 输入 @ 筛选并选中未保存的「第一回」。
    const input = page.getByLabel('消息', { exact: true });
    await input.click();
    await page.keyboard.type('@第一');
    const mentionList = page.getByRole('listbox', { name: '引用作品条目', exact: true });
    await expect(mentionList).toBeVisible();
    await mentionList.getByRole('option', { name: /第一回/ }).click();
    await expect(page.getByRole('group', { name: '引用条目 第一回', exact: true })).toBeVisible();

    // 通过原生选择框选取图片和文本附件。
    await pickAttachments(['scene.png', 'outline.txt']);
    const imgDraft = page.getByRole('group', { name: '附件 scene.png', exact: true });
    await expect(imgDraft).toBeVisible();
    await expect(imgDraft.locator('img')).toBeVisible();
    await expect(page.getByRole('group', { name: '附件 outline.txt', exact: true })).toBeVisible();

    // 纯文本模型阻止发送图片附件并给出提示。
    await expect(page.getByText('当前模型不支持图片，请切换支持读图的模型或移除图片附件')).toBeVisible();
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();

    // 切到读图模型后解除限制。
    await page.getByLabel('会话模型', { exact: true }).click();
    await page.getByRole('option', { name: '读图模型', exact: true }).click();
    await expect(page.getByText('当前模型不支持图片，请切换支持读图的模型或移除图片附件')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled();

    await input.fill('请结合附图和第一回核对线索');
    await page.getByRole('button', { name: '发送', exact: true }).click();

    // 被 @ 引用的第一回未保存，发送前弹窗确认保存。
    const unsaved = page.getByRole('dialog', { name: '保存未保存的修改？', exact: true });
    await expect(unsaved).toBeVisible();
    await unsaved.getByRole('button', { name: '保存并继续', exact: true }).click();

    await captured;
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '第一回', exact: true })).toBeVisible();

    const payload = requests.join('\n');
    expect(payload).toContain('<referenced_entries>');
    expect(payload).toContain('文稿《第一回》');
    expect(payload).toContain('<attachments>');
    expect(payload).toContain('outline.txt');
    expect(payload).toContain('可用 read 等只读工具按需读取');
    expect(payload).toContain('data:image/png;base64,');

    // 已发送消息展示引用与附件芯片；点击引用可切回「第一回」，点击图片可打开 Lightbox。
    const openRef = page.getByRole('button', { name: '打开引用 第一回', exact: true });
    const previewImg = page.getByRole('button', { name: '预览图片 scene.png', exact: true });
    const openFile = page.getByRole('button', { name: '打开附件 outline.txt', exact: true });
    await expect(openRef).toBeVisible();
    await expect(previewImg.locator('img')).toBeVisible();
    await expect(openFile).toBeVisible();

    await openRef.click();
    await expect(page.getByRole('tab', { name: '第一回', exact: true })).toHaveAttribute('aria-selected', 'true');

    await previewImg.click();
    const lightbox = page.getByRole('dialog', { name: 'scene.png', exact: true });
    await expect(lightbox.locator('img')).toBeVisible();
    await lightbox.getByRole('button', { name: '关闭预览', exact: true }).click();
    await expect(lightbox).toHaveCount(0);

    // 重启后历史搜索可通过附件名命中并展示“引用/附件”徽章，点开后图片附件仍可读取预览。
    await workbench.restart();
    page = workbench.page;
    await menu(page, '会话', '历史会话');
    await page.getByRole('searchbox', { name: '搜索会话', exact: true }).fill('outline.txt');
    const hit = page.locator('.session-hit').first();
    await expect(hit).toBeVisible();
    await expect(hit.getByText('引用/附件', { exact: true })).toBeVisible();
    await hit.click();

    const reloadedImg = page.getByRole('button', { name: '预览图片 scene.png', exact: true });
    await expect(reloadedImg.locator('img')).toBeVisible();
    await reloadedImg.click();
    const reopenedLightbox = page.getByRole('dialog', { name: 'scene.png', exact: true });
    await expect(reopenedLightbox.locator('img')).toBeVisible();
    await reopenedLightbox.getByRole('button', { name: '关闭预览', exact: true }).click();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

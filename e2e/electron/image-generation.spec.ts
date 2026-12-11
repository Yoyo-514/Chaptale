import { expect, test, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

import { Workbench } from './fixtures/workbench';

const desktop = path.resolve('apps/desktop');
// 1×1 PNG。
const samplePngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const samplePngBytes = Buffer.from(samplePngBase64, 'base64');

let workbench: Workbench;
let page: Page;

async function menu(target: Page, group: string, item: string) {
  await target.getByRole('menubar').getByRole('menuitem', { name: group, exact: true }).click();
  await target.getByRole('menu').getByText(item, { exact: true }).click();
}

async function onlyWork(target: Page): Promise<string> {
  return target.evaluate(async () => {
    const works = await window.chaptaleDesktop.creation.request('listWorks', {});
    if (!works.ok) throw new Error(works.error.message);
    return works.value[0]!.id;
  });
}

async function readClipboardImageSize(target: Workbench) {
  return target.application.evaluate(async ({ clipboard, nativeImage }) => {
    const items = await clipboard.read();
    for (const item of items) {
      if (!item.types.includes('image/png')) continue;
      const blob = await item.getType('image/png');
      const image = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()));
      if (!image.isEmpty()) return image.getSize();
    }
    return null;
  });
}

test.beforeEach(async () => {
  workbench = await Workbench.start('image-generation');
  page = workbench.page;
});

test.afterEach(async () => {
  await workbench.dispose(test.info().status !== test.info().expectedStatus);
});

test('配置本地生图档案、手动生图、重启保留暂存画廊、归档到资料树并在 Lightbox 溯源再生成', async () => {
  test.setTimeout(90_000);

  const imageRequests: Array<{ method: string; url: string; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const url = request.url ?? '/';
      const body = Buffer.concat(chunks).toString('utf8');
      imageRequests.push({ method: request.method ?? 'GET', url, body });
      response.setHeader('Content-Type', 'application/json');
      if (url.endsWith('/sdapi/v1/sd-models')) {
        response.end(JSON.stringify([{ title: 'ink-xl.safetensors', model_name: 'ink-xl.safetensors' }]));
        return;
      }
      if (url.endsWith('/sdapi/v1/txt2img') || url.endsWith('/sdapi/v1/img2img')) {
        response.end(JSON.stringify({ images: [samplePngBase64] }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await workbench.createWork('长安画卷');
    await expect(page.getByRole('complementary', { name: '作品导航' })).toBeVisible();

    // 1) 通过“设置 → 图像生成”添加本地 SD WebUI 生图档案并拉取模型列表。
    await menu(page, '会话', '图像生成设置…');
    const settings = page.getByRole('dialog');
    await expect(settings.getByRole('heading', { name: '图像生成', exact: true })).toBeVisible();

    await settings.getByLabel('档案名称', { exact: true }).fill('本地画室');
    await settings.getByRole('combobox', { name: '接口协议', exact: true }).click();
    await page.getByRole('option', { name: 'Stable Diffusion WebUI（本地）', exact: true }).click();
    await settings.getByLabel('服务地址', { exact: true }).fill(`http://127.0.0.1:${port}`);
    await settings.getByRole('button', { name: '拉取模型', exact: true }).click();
    await expect(settings.getByLabel('模型名称', { exact: true })).toHaveValue('ink-xl.safetensors');

    await settings.getByRole('button', { name: '保存', exact: true }).click();
    await expect(settings.getByRole('status')).toContainText('生图档案已保存');
    await expect(settings.getByRole('navigation', { name: '生图档案列表', exact: true })).toContainText('本地画室');
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

    // 2) 从活动栏打开手动生图面板，填写提示词与高级参数生成图片。
    await page.getByRole('button', { name: '图像生成', exact: true }).click();
    const panel = page.getByRole('complementary', { name: '图像生成', exact: true });
    await expect(panel).toBeVisible();

    await panel
      .getByPlaceholder('描述画面主体、光线、构图与氛围…（Ctrl+Enter 立即生成）')
      .fill('暮色长安朱雀门，飘雪灯笼');
    await panel.getByRole('button', { name: /高级参数/ }).click();
    await panel.getByPlaceholder('不希望出现在画面中的元素（可选）').fill('水印, 模糊');
    await panel.getByPlaceholder('留空随机').fill('7788');
    await panel.getByRole('button', { name: '生成图片', exact: true }).click();

    const gallery = panel.getByRole('region', { name: '暂存画廊', exact: true });
    await expect(gallery.locator('article')).toHaveCount(1);
    await expect(gallery.locator('article img')).toBeVisible();
    await expect(gallery).toContainText('暮色长安朱雀门');
    await expect(gallery).toContainText('Seed 7788');

    const genReq = imageRequests.find(item => item.url.endsWith('/sdapi/v1/txt2img'));
    expect(genReq).toBeDefined();
    expect(JSON.parse(genReq!.body)).toMatchObject({
      prompt: '暮色长安朱雀门，飘雪灯笼',
      negative_prompt: '水印, 模糊',
      seed: 7788,
      override_settings: { sd_model_checkpoint: 'ink-xl.safetensors' }
    });

    // 3) 重启 Electron 后，暂存画廊持久化保留，再将其归档至作品资料树。
    await workbench.restart();
    page = workbench.page;
    await page.getByRole('button', { name: '图像生成', exact: true }).click();
    const reopenedPanel = page.getByRole('complementary', { name: '图像生成', exact: true });
    const reopenedGallery = reopenedPanel.getByRole('region', { name: '暂存画廊', exact: true });
    await expect(reopenedGallery.locator('article')).toHaveCount(1);
    await expect(reopenedGallery.locator('article img')).toBeVisible();
    await expect(reopenedGallery).toContainText('Seed 7788');

    await reopenedGallery.getByRole('button', { name: '保存到资料树', exact: true }).click();
    const saveDialog = page.getByRole('dialog', { name: '保存到作品资料树', exact: true });
    await saveDialog.getByPlaceholder('例如 character-portrait.png').fill('朱雀雪夜.png');
    await saveDialog.getByRole('button', { name: '保存到资料树', exact: true }).click();
    await expect(reopenedGallery).toContainText('已归档');

    // 验证暂存画廊“复制图片”将真实图片写入系统剪贴板。
    await workbench.application.evaluate(({ clipboard }) => clipboard.clear());
    const copyStagedButton = reopenedGallery.getByRole('button', { name: '复制图片', exact: true });
    await expect(copyStagedButton).toBeVisible();
    await copyStagedButton.click();
    await expect.poll(() => readClipboardImageSize(workbench)).toEqual({ width: 1, height: 1 });

    // 4) 切回资料树，验证图片右键菜单复制图片，再打开 Lightbox 溯源并点击“以此参数再生成”。
    await page.getByRole('button', { name: '作品', exact: true }).click();
    await page.getByRole('tablist', { name: '内容区域' }).getByRole('tab', { name: '资料', exact: true }).click();
    const savedTreeItem = page.getByRole('treeitem', { name: '朱雀雪夜.png', exact: true });
    await expect(savedTreeItem).toBeVisible();

    await workbench.application.evaluate(({ clipboard }) => clipboard.clear());
    await savedTreeItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '复制图片', exact: true }).click();
    await expect.poll(() => readClipboardImageSize(workbench)).toEqual({ width: 1, height: 1 });

    await savedTreeItem.click();

    const lightbox = page.getByRole('dialog', { name: '朱雀雪夜.png', exact: true });
    await expect(lightbox.locator('img')).toBeVisible();
    await expect(lightbox.getByRole('button', { name: '复制图片', exact: true })).toBeVisible();
    await lightbox.getByRole('button', { name: '查看生成信息', exact: true }).click();

    const aside = lightbox.getByRole('complementary', { name: '生成信息', exact: true });
    await expect(aside).toBeVisible();
    await expect(aside).toContainText('手动生成');
    await expect(aside).toContainText('暮色长安朱雀门，飘雪灯笼');
    await expect(aside).toContainText('水印, 模糊');
    await expect(aside).toContainText('本地画室');
    await expect(aside).toContainText('SD WebUI');
    await expect(aside).toContainText('ink-xl.safetensors');
    await expect(aside).toContainText('Seed 7788');

    await aside.getByRole('button', { name: '以此参数再生成', exact: true }).click();
    await expect(lightbox).toHaveCount(0);

    const studioAfterReuse = page.getByRole('complementary', { name: '图像生成', exact: true });
    await expect(studioAfterReuse).toBeVisible();
    await expect(
      studioAfterReuse.getByPlaceholder('描述画面主体、光线、构图与氛围…（Ctrl+Enter 立即生成）')
    ).toHaveValue('暮色长安朱雀门，飘雪灯笼');
    await expect(studioAfterReuse.getByPlaceholder('不希望出现在画面中的元素（可选）')).toHaveValue('水印, 模糊');
    await expect(studioAfterReuse.getByPlaceholder('留空随机')).toHaveValue('7788');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Agent 自动生图默认关闭并支持单会话覆写，会话生成图归档后可从资料树 Lightbox 跳回来源会话', async () => {
  test.setTimeout(90_000);

  const chatRequests: string[] = [];
  let markCaptured!: () => void;
  const nextCapture = () =>
    new Promise<void>(resolve => {
      markCaptured = resolve;
    });

  // 本地端点仅捕获发往对话模型的请求体并返回错误，绝不伪造模型回复。
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      chatRequests.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '离线捕获结束' } }));
      markCaptured();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await workbench.createWork('雪原手记');
    await expect(page.getByRole('complementary', { name: '作品导航' })).toBeVisible();
    const workId = await onlyWork(page);

    // 1) 配置离线聊天模型和默认关闭 Agent 自动生图的生图档案。
    await page.evaluate(async localPort => {
      const host = window.chaptaleDesktop.agentHost;
      await host.request('saveProvider', {
        id: 'image-policy-local',
        apiKey: 'offline-local',
        config: {
          baseUrl: `http://127.0.0.1:${localPort}/v1`,
          api: 'openai-completions',
          models: [{ id: 'capture', name: '离线策略模型', contextWindow: 8192, maxTokens: 512 }]
        }
      });
      await host.request('saveImageGenerationSettings', {
        allowAgent: false,
        defaultProfileId: 'stub-img',
        profiles: [
          {
            id: 'stub-img',
            name: '云端生图',
            api: 'openai-images',
            baseUrl: 'http://127.0.0.1:9/v1',
            model: 'gpt-image-1',
            apiKey: 'sk-offline'
          }
        ]
      });
    }, port);

    await menu(page, '会话', '新建会话');
    await page.getByLabel('会话模型', { exact: true }).click();
    await page.getByRole('option', { name: '离线策略模型', exact: true }).click();

    // 全局默认关闭时，发往模型的请求不得声明 generate_image 工具。
    let captured = nextCapture();
    await page.getByLabel('消息', { exact: true }).fill('默认关闭时只讨论剧情');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await captured;
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    expect(chatRequests[0]).not.toContain('"generate_image"');

    // 在单会话设置中切为“本会话允许”，后续请求应立即带上 generate_image 工具声明。
    await page.getByRole('button', { name: '更多会话操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '会话设置', exact: true }).click();
    await page.getByRole('combobox', { name: '本会话 Agent 自动生图', exact: true }).click();
    await page.getByRole('option', { name: '本会话允许', exact: true }).click();
    await page.getByRole('button', { name: '返回会话', exact: true }).click();

    captured = nextCapture();
    await page.getByLabel('消息', { exact: true }).fill('本会话开启后再发送');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await captured;
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    expect(chatRequests[1]).toContain('"generate_image"');
    expect(chatRequests[1]).toContain('"referencePaths"');

    // 2) 用真实 pi SessionManager 写入带 generate_image 工具结果与真实附件文件的历史，
    // 验证会话生图卡片渲染、归档至资料树以及 Lightbox“查看来源会话”回跳。
    const state = await page.evaluate(() => window.chaptaleDesktop.agentHost.request('state', undefined));
    const sessionsDir = path.join(workbench.home, '.chaptale/creation/sessions', workId);
    await mkdir(sessionsDir, { recursive: true });
    const fixtureOutput = path.join(workbench.home, 'generated-session-fixture.json');
    const attachmentId = 'att-castle-1';

    await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { SessionManager } from '@earendil-works/pi-coding-agent';
      import { mkdir, writeFile } from 'node:fs/promises';
      import path from 'node:path';
      const [cwd, directory, output, instructions, attachmentId, pngBase64] = process.argv.slice(1);
      const manager = SessionManager.create(cwd, directory);
      const sessionId = manager.getSessionId();
      const sessionFile = manager.getSessionFile();
      manager.appendModelChange('image-policy-local', 'capture');
      manager.appendCustomEntry('chaptale-agent-instructions', { entries: JSON.parse(instructions) });
      manager.appendCustomEntry('chaptale-edit-mode', { mode: 'discuss' });
      manager.appendSessionInfo('古堡插图讨论');
      const attDir = path.join(path.dirname(sessionFile), 'attachments', sessionId, attachmentId);
      await mkdir(attDir, { recursive: true });
      const bytes = Buffer.from(pngBase64, 'base64');
      await writeFile(path.join(attDir, 'castle.png'), bytes);
      const generation = {
        prompt: '满月下的雪原石堡，暖黄色窗火',
        negativePrompt: '模糊, 现代建筑',
        provider: 'openai-images',
        model: 'gpt-image-1',
        aspectRatio: '16:9',
        size: '2K',
        params: { profileId: 'stub-img', profileName: '云端生图' },
        references: [],
        source: 'agent',
        sourceSessionId: sessionId,
        usage: null,
        createdAt: Date.UTC(2026, 5, 1, 12, 30)
      };
      manager.appendMessage({ role: 'user', content: '请帮我生成一张雪原石堡概念图', timestamp: Date.now() });
      manager.appendMessage({
        role: 'assistant',
        api: 'openai-completions',
        provider: 'image-policy-local',
        model: 'capture',
        content: [{ type: 'toolCall', id: 'call-img-1', name: 'generate_image', arguments: { prompt: generation.prompt } }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: Date.now()
      });
      manager.appendMessage({
        role: 'toolResult',
        toolCallId: 'call-img-1',
        toolName: 'generate_image',
        content: [{ type: 'text', text: '已生成 1 张图片。' }],
        details: {
          generatedImages: [
            {
              attachmentId,
              fileName: 'castle.png',
              mimeType: 'image/png',
              size: bytes.byteLength,
              generation
            }
          ]
        },
        isError: false,
        timestamp: Date.now()
      });
      await writeFile(output, JSON.stringify({ file: sessionFile, sessionId }));
    `,
        workbench.home,
        sessionsDir,
        fixtureOutput,
        JSON.stringify(state.settings.defaultInstructions),
        attachmentId,
        samplePngBytes.toString('base64')
      ],
      { cwd: desktop }
    );

    const fixture = JSON.parse(await readFile(fixtureOutput, 'utf8')) as { file: string; sessionId: string };
    await page.evaluate(input => window.chaptaleDesktop.agentHost.request('open', input), { file: fixture.file });

    // 切换到刚刚打开的“古堡插图讨论”会话，验证图片卡片并归档到资料树。
    await page.getByRole('button', { name: '切换会话', exact: true }).click();
    await page.getByRole('menuitem', { name: '查看古堡插图讨论', exact: true }).click();

    const chatGallery = page.getByRole('region', { name: '生成的图片', exact: true });
    await expect(chatGallery).toBeVisible();
    await expect(chatGallery.locator('img')).toBeVisible();

    await chatGallery.getByRole('button', { name: '保存到资料树', exact: true }).click();
    const saveDialog = page.getByRole('dialog', { name: '保存到作品资料树', exact: true });
    await saveDialog.getByPlaceholder('例如 character-portrait.png').fill('雪夜古堡.png');
    await saveDialog.getByRole('button', { name: '保存到资料树', exact: true }).click();
    await expect(chatGallery).toContainText('已保存至资料树');
    await workbench.application.evaluate(({ clipboard }) => clipboard.clear());
    const copyChatImageButton = chatGallery.getByRole('button', { name: '复制图片', exact: true });
    await expect(copyChatImageButton).toBeVisible();
    await copyChatImageButton.click();
    await expect.poll(() => readClipboardImageSize(workbench)).toEqual({ width: 1, height: 1 });

    // 切回先前的会话并收起右侧协作栏，再从资料树打开“雪夜古堡.png”验证“查看来源会话”一键回跳。
    await page.getByRole('button', { name: '切换会话', exact: true }).click();
    await page.getByRole('menuitem', { name: '查看默认关闭时只讨论剧情', exact: true }).click();
    await page.getByRole('button', { name: '会话', exact: true }).click();

    await page.getByRole('tablist', { name: '内容区域' }).getByRole('tab', { name: '资料', exact: true }).click();
    const archivedItem = page.getByRole('treeitem', { name: '雪夜古堡.png', exact: true });
    await expect(archivedItem).toBeVisible();
    await archivedItem.click();

    const lightbox = page.getByRole('dialog', { name: '雪夜古堡.png', exact: true });
    await expect(lightbox.locator('img')).toBeVisible();
    await lightbox.getByRole('button', { name: '查看生成信息', exact: true }).click();

    const aside = lightbox.getByRole('complementary', { name: '生成信息', exact: true });
    await expect(aside).toContainText('Agent 生成');
    await expect(aside).toContainText('满月下的雪原石堡，暖黄色窗火');
    await aside.getByRole('button', { name: '查看来源会话', exact: true }).click();

    await expect(lightbox).toHaveCount(0);
    await expect(page.getByRole('button', { name: '切换会话', exact: true })).toHaveText('古堡插图讨论');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

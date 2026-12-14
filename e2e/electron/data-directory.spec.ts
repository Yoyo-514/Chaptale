import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const desktop = path.resolve('apps/desktop');
const executablePath = createRequire(path.join(desktop, 'package.json'))('electron') as string;
const applications = new Set<ElectronApplication>();
let home: string;

test.beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'chaptale-data-dir-e2e-'));
  await mkdir(path.join(home, '.chaptale'));
});

test.afterEach(async () => {
  for (const app of applications) await app.close();
  applications.clear();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

function launchOptions(root: string, profile = 'user-data') {
  const env = { ...process.env, HOME: root, USERPROFILE: root, NODE_ENV: 'production' };
  delete (env as Record<string, string | undefined>).VITE_DEV_SERVER_URL;
  delete (env as Record<string, string | undefined>).ELECTRON_RUN_AS_NODE;
  return { executablePath, args: [desktop, `--user-data-dir=${path.join(root, profile)}`], env };
}

async function launch(root = home) {
  const app = await electron.launch(launchOptions(root));
  applications.add(app);
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

const settingsFile = (root = home) => path.join(root, '.chaptale/settings.json');

async function openSharedDirectory() {
  const dataDir = path.join(home, '作品数据');
  const other = path.join(home, '另一个用户');
  await mkdir(dataDir);
  await mkdir(path.join(other, '.chaptale'), { recursive: true });
  const settings = JSON.stringify({ version: 1, dataDir, checkUpdatesOnStartup: false });
  await writeFile(settingsFile(), settings);
  await writeFile(settingsFile(other), settings);
  const first = await launch();
  await expect(first.page.getByRole('button', { name: '新建作品', exact: true })).toBeVisible();
  const created = await first.page.evaluate(() =>
    window.chaptaleDesktop.creation.request('createWork', {
      commandId: crypto.randomUUID(),
      title: '旧渡口',
      kind: 'novel'
    })
  );
  expect(created).toMatchObject({ ok: true });
  const second = await launch(other);
  await expect(second.page.getByRole('heading', { name: '数据文件夹正在使用中' })).toBeVisible();
  await expect(second.page.getByText(dataDir, { exact: true })).toBeVisible();
  return { first, second };
}

test('另一份配置不能同时打开同一数据目录，原实例退出后可以重试', async () => {
  const { first, second } = await openSharedDirectory();
  const { page } = second;
  await expect(page.evaluate(() => window.chaptaleDesktop.creation.request('listWorks', {}))).rejects.toThrow(
    '另一个 Chaptale'
  );
  await first.app.close();
  applications.delete(first.app);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('button', { name: '旧渡口', exact: true })).toBeVisible();
});

test('目录被占用时另选位置，两份配置可以同时使用各自的作品库', async () => {
  const { first, second } = await openSharedDirectory();
  const separate = path.join(home, '独立数据');
  await mkdir(separate);
  await second.app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as typeof dialog.showOpenDialog;
  }, separate);
  await second.page.getByRole('button', { name: '选择其他位置' }).click();
  await expect(second.page.getByRole('button', { name: '新建作品', exact: true })).toBeVisible();
  expect(await second.page.evaluate(() => window.chaptaleDesktop.creation.request('listWorks', {}))).toEqual({
    ok: true,
    value: []
  });
  expect(await first.page.evaluate(() => window.chaptaleDesktop.creation.request('listWorks', {}))).toMatchObject({
    ok: true,
    value: [{ title: '旧渡口' }]
  });
});

test('同一配置再次启动时恢复已有窗口，不另开应用', async () => {
  await writeFile(settingsFile(), JSON.stringify({ version: 1, checkUpdatesOnStartup: false }));
  const { app, page } = await launch();
  await expect(page.getByRole('heading', { name: '选择数据存放位置' })).toBeVisible();
  const window = await app.browserWindow(page);
  await window.evaluate(win => win.minimize());
  await expect.poll(() => window.evaluate(win => win.isMinimized())).toBe(true);

  // Electron 的 profile 不决定 Chaptale 的配置目录。
  const { args, env } = launchOptions(home, 'another-profile');
  await promisify(execFile)(executablePath, args, { env, timeout: 10_000 });
  await expect.poll(() => window.evaluate(win => win.isMinimized())).toBe(false);
  expect(app.windows()).toEqual([page]);
});

test('首次启动先选择数据位置，确认后作品库建在所选文件夹', async () => {
  await writeFile(settingsFile(), JSON.stringify({ version: 1, workspace: {}, checkUpdatesOnStartup: false }));
  const { page } = await launch();
  await expect(page.getByRole('heading', { name: '选择数据存放位置' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: '数据存放位置' })).toHaveValue(path.join(home, '.chaptale', 'data'));
  await expect(page.getByRole('button', { name: '新建作品', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '开始使用', exact: true }).click();
  await expect(page.getByRole('button', { name: '新建作品', exact: true })).toBeVisible();
  expect(JSON.parse(await readFile(settingsFile(), 'utf8'))).toMatchObject({
    dataDir: path.join(home, '.chaptale', 'data')
  });
  await expect.poll(() => existsSync(path.join(home, '.chaptale/data/library.sqlite'))).toBe(true);
});

test('记录的数据文件夹不存在时停在说明页，不新建目录；文件夹恢复后重试进入', async () => {
  const missing = path.join(home, '移动硬盘', 'Chaptale');
  await writeFile(
    settingsFile(),
    JSON.stringify({ version: 1, workspace: {}, dataDir: missing, checkUpdatesOnStartup: false })
  );
  const { page } = await launch();
  await expect(page.getByRole('heading', { name: '找不到数据文件夹' })).toBeVisible();
  await expect(page.getByText(missing, { exact: true })).toBeVisible();
  expect(existsSync(missing)).toBe(false);
  await mkdir(missing, { recursive: true });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('button', { name: '新建作品', exact: true })).toBeVisible();
});

import { app, BrowserWindow, dialog } from 'electron';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { registerApplicationHostIpc } from '../application-host/ipc';
import { DesktopApplicationProcess } from '../application-host/process';
import { claimDirectory } from '../infra/filesystem/directory-owner';
import { configureTrustedRendererUrl } from '../infra/security/trusted-ipc';
import { createAppContext } from './app-context';
import { registerApplicationIpc } from './ipc-registry';
import { createMainWindow } from './main-window';

const currentFilePath = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFilePath);
const appUserModelId = 'com.chaptale.desktop';

/**
 * 装配 Electron 主进程的生命周期、共享服务、IPC 与主窗口。
 *
 * 启动入口只负责确定依赖创建顺序；具体业务由 AppContext 中的服务承担，避免生命周期回调持有分散状态。
 */
export function bootstrapDesktopApp(): void {
  const startup = app.whenReady().then(async () => {
    if (process.platform === 'win32') {
      app.setAppUserModelId(appUserModelId);
    }

    // 开发服务器和打包后的 file URL 共用同一信任入口，必须先配置白名单再创建窗口和注册 IPC。
    const rendererEntryUrl =
      process.env.VITE_DEV_SERVER_URL ?? pathToFileURL(path.join(currentDir, '../renderer/index.html')).toString();
    configureTrustedRendererUrl(rendererEntryUrl);

    const context = createAppContext();
    const { rootDir } = context.settingsService;
    await mkdir(rootDir, { recursive: true });
    const instance = await claimDirectory('config', await stat(rootDir, { bigint: true }));
    if (!instance) {
      app.quit();
      return;
    }
    // will-quit 会等待最后一次备份和宿主退出，期间两个目录仍归本实例使用。
    app.on('quit', () => {
      context.dataDirectory.close();
      instance.close();
    });
    const hostRoot = path.join(rootDir, 'pi');
    // 作品与会话历史在作者选择的数据目录；模型配置、凭据与应用设置留在应用配置目录。
    const host = new DesktopApplicationProcess(path.join(currentDir, 'application-host.js'), async () => {
      const dataDir = await context.dataDirectory.resolve();
      return {
        creationDir: dataDir,
        agent: {
          cwd: path.join(hostRoot, 'work'),
          configDir: path.join(hostRoot, 'config'),
          agentDir: path.join(hostRoot, 'agent'),
          sessionDir: path.join(dataDir, 'sessions'),
          generatedDir: path.join(dataDir, 'generated'),
          settingsFile: path.join(hostRoot, 'settings.json')
        }
      };
    });
    registerApplicationHostIpc(host);
    const scheduled = registerApplicationIpc(context, host.creation);
    host.onReady(() => {
      void scheduled.start();
    });
    let stopping = false;
    let stopped = false;
    // 窗口关闭已获确认后再停止宿主；取消退出时，后台会话继续运行。
    app.on('will-quit', event => {
      if (stopped) return;
      event.preventDefault();
      if (stopping) return;
      stopping = true;
      const finish = () => {
        stopped = true;
        app.quit();
      };
      void scheduled
        .close()
        .catch(error => console.error('退出时作品定时备份失败', error))
        .then(() => host.dispose())
        .then(finish, () => {
          console.error('退出时资源释放失败');
          finish();
        });
    });
    // 主题要在建窗口之前读到：backgroundColor 决定首帧之前那一瞬露出的底色，
    // 建完再改就已经闪过去了。
    const { theme } = await context.settingsService.readSettings();
    function activate() {
      if (stopping) return;
      const [window] = BrowserWindow.getAllWindows();
      if (!window) {
        createMainWindow(rendererEntryUrl, theme);
        return;
      }
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
    activate();
    instance.on('connection', activate);
    app.on('activate', activate);
  });

  void startup.catch(error => {
    dialog.showErrorBox('无法启动 Chaptale', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

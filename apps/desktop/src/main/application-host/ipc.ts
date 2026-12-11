import { BrowserWindow, dialog, nativeImage, shell, type OpenDialogOptions } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

import { maxAttachmentBytes } from '@chaptale/agent-host/protocol';
import type { CommandDefinitions, RpcClient, RpcCommand } from '@chaptale/contracts';

import { APPLICATION_HOST_CHANNELS, type HostChannels } from '../../bridge/channels';
import type {
  AddFileDataInput,
  AttachmentTarget,
  DesktopAgentClient,
  DesktopCreationClient,
  FileAction,
  FileReadTarget,
  FileTarget,
  SelectedAttachmentFile,
  StagedImageTarget
} from '../../bridge/contracts';
import { showOpenDialog } from '../infra/electron/dialog';
import { openPathOrThrow } from '../infra/electron/shell';
import { handleTrustedIpc } from '../infra/security/trusted-ipc';
import type { DesktopApplicationProcess } from './process';
import { resolveAuthorizedSkillRevealPath } from './skill-paths';

const previewableImageExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico']);

function buildThumbnailDataUrl(filePath: string, size: number): string | undefined {
  if (size <= 0 || size > maxAttachmentBytes) return undefined;
  if (!previewableImageExts.has(extname(filePath).toLowerCase())) return undefined;
  try {
    const image = nativeImage.createFromPath(filePath);
    if (image.isEmpty()) return undefined;
    const { width, height } = image.getSize();
    const resized =
      width > 128 || height > 128 ? image.resize(width >= height ? { width: 128 } : { height: 128 }) : image;
    return resized.toDataURL();
  } catch {
    return undefined;
  }
}

function parseAttachmentTarget(target: AttachmentTarget): AttachmentTarget {
  if (
    !target ||
    typeof target.id !== 'string' ||
    !target.id ||
    typeof target.attachmentId !== 'string' ||
    !target.attachmentId
  ) {
    throw new Error('附件参数无效');
  }
  return { id: target.id, attachmentId: target.attachmentId };
}

function parseStagedImageTarget(target: StagedImageTarget): StagedImageTarget {
  if (
    !target ||
    typeof target.workId !== 'string' ||
    !target.workId ||
    typeof target.imageId !== 'string' ||
    !target.imageId
  ) {
    throw new Error('暂存图片参数无效');
  }
  return { workId: target.workId, imageId: target.imageId };
}

async function collectSelectedFiles(filePaths: readonly string[]): Promise<SelectedAttachmentFile[]> {
  const files: SelectedAttachmentFile[] = [];
  for (const filePath of filePaths) {
    const info = await stat(filePath);
    if (!info.isFile()) continue;
    const previewDataUrl = buildThumbnailDataUrl(filePath, info.size);
    files.push({
      path: filePath,
      name: basename(filePath),
      size: info.size,
      ...(previewDataUrl && { previewDataUrl })
    });
  }
  return files;
}

function registerClient<C extends CommandDefinitions<C>, E>(client: RpcClient<C, E>, channels: HostChannels): void {
  handleTrustedIpc(channels.request, (_event, command: RpcCommand<C>) => client.request(command.method, command.input));
  client.subscribe(event => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channels.event, event);
  });
}

export function registerApplicationHostIpc(host: DesktopApplicationProcess): void {
  registerClient(host.agent, APPLICATION_HOST_CHANNELS.agent);
  registerClient(host.creation, APPLICATION_HOST_CHANNELS.creation);
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.agent.selectSkillSource,
    async (event, kind: Parameters<NonNullable<DesktopAgentClient['selectSkillSource']>>[0]) => {
      let options: OpenDialogOptions;
      if (kind === 'directory') {
        options = { title: '选择包含 SKILL.md 的技能文件夹', properties: ['openDirectory'] };
      } else if (kind === 'file') {
        options = {
          title: '选择技能 Markdown 文件',
          properties: ['openFile'],
          filters: [{ name: 'Markdown 技能文件', extensions: ['md'] }]
        };
      } else {
        throw new Error('技能导入源类型无效');
      }
      const result = await showOpenDialog(BrowserWindow.fromWebContents(event.sender), options);
      return result.canceled ? null : (result.filePaths[0] ?? null);
    }
  );
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.agent.revealSkillPath,
    async (_event, input: Parameters<NonNullable<DesktopAgentClient['revealSkillPath']>>[0]) => {
      const snapshot = await host.agent.request('listSkills', {
        workId: input?.workId ?? null
      });
      const resolved = resolveAuthorizedSkillRevealPath(snapshot, input?.filePath);
      if (resolved.kind === 'directory') {
        await mkdir(resolved.path, { recursive: true });
        return openPathOrThrow(resolved.path);
      }
      shell.showItemInFolder(resolved.path);
    }
  );
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.agent.selectAttachments,
    async (event): Promise<SelectedAttachmentFile[] | null> => {
      const result = await showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: '添加附件',
        properties: ['openFile', 'multiSelections']
      });
      if (result.canceled) return null;
      return collectSelectedFiles(result.filePaths);
    }
  );
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.agent.readAttachment, async (_event, target: AttachmentTarget) => {
    const located = await host.agent.request('locateAttachment', parseAttachmentTarget(target));
    return readFile(located.path);
  });
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.agent.openAttachment, async (_event, target: AttachmentTarget) => {
    const located = await host.agent.request('locateAttachment', parseAttachmentTarget(target));
    return openPathOrThrow(located.path);
  });
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.agent.readStagedImage, async (_event, target: StagedImageTarget) => {
    const located = await host.agent.request('locateStagedImage', parseStagedImageTarget(target));
    return readFile(located.path);
  });
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.agent.openStagedImage, async (_event, target: StagedImageTarget) => {
    const located = await host.agent.request('locateStagedImage', parseStagedImageTarget(target));
    return openPathOrThrow(located.path);
  });
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.agent.selectReferenceImages,
    async (event): Promise<SelectedAttachmentFile[] | null> => {
      const result = await showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: '选择参考图',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
      });
      if (result.canceled) return null;
      return collectSelectedFiles(result.filePaths);
    }
  );
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.creation.selectPaths,
    async (event, purpose: Parameters<DesktopCreationClient['selectPaths']>[0]) => {
      let options: OpenDialogOptions;
      switch (purpose) {
        case 'import-files':
          options = {
            title: '导入文稿或资料',
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: '文本文件', extensions: ['txt', 'md', 'markdown'] }]
          };
          break;
        case 'import-directory':
          options = { title: '选择导入目录', properties: ['openDirectory'] };
          break;
        case 'export-directory':
          options = { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] };
          break;
        case 'import-package':
          options = {
            title: '导入作品包',
            properties: ['openFile'],
            filters: [{ name: 'Chaptale 作品包', extensions: ['chaptale'] }]
          };
          break;
        case 'add-files':
          options = { title: '添加文件', properties: ['openFile', 'multiSelections'] };
          break;
        default:
          throw new Error('文件选择用途无效');
      }
      const result = await showOpenDialog(BrowserWindow.fromWebContents(event.sender), options);
      return result.canceled ? null : result.filePaths;
    }
  );
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.creation.selectPackageSavePath, async (event, title: string) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: '导出作品包',
      defaultPath: `${String(title).replace(/[\\/:*?"<>|]/g, '_')}.chaptale`,
      filters: [{ name: 'Chaptale 作品包', extensions: ['chaptale'] }]
    };
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    return result.canceled || !result.filePath ? null : result.filePath;
  });
  async function locate(target: FileTarget, trashed = false): Promise<string> {
    const result = await host.creation.request('locateFile', {
      workId: target.workId,
      entryId: target.entryId,
      trashed
    });
    if (!result.ok) throw new Error(result.error.message);
    return result.value.path;
  }
  handleTrustedIpc(
    APPLICATION_HOST_CHANNELS.creation.fileAction,
    async (_event, target: FileTarget, action: FileAction) => {
      const path = await locate(target);
      switch (action) {
        case 'open':
          return openPathOrThrow(path);
        case 'open-with':
          if (process.platform !== 'win32') throw new Error('当前系统不支持选择打开方式');
          // Windows 的“打开方式”对话框。
          spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', path], { detached: true, stdio: 'ignore' }).unref();
          return;
        case 'show-in-folder':
          shell.showItemInFolder(path);
          return;
        default:
          throw new Error('文件操作无效');
      }
    }
  );
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.creation.readFile, async (_event, target: FileReadTarget) =>
    readFile(await locate(target, target.trashed))
  );
  // 先写入临时目录再按路径添加，复制、登记与失败清理沿用 addFiles。
  handleTrustedIpc(APPLICATION_HOST_CHANNELS.creation.addFileData, async (_event, input: AddFileDataInput) => {
    const directory = await mkdtemp(join(tmpdir(), 'chaptale-file-'));
    try {
      const path = join(directory, basename(input.fileName));
      await writeFile(path, input.data);
      const result = await host.creation.request('addFiles', {
        commandId: randomUUID(),
        workId: input.workId,
        parentId: input.parentId,
        paths: [path]
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  host.onExit(message => {
    for (const window of BrowserWindow.getAllWindows())
      window.webContents.send(APPLICATION_HOST_CHANNELS.disconnected, message);
  });
}

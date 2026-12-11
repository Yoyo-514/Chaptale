import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APPLICATION_HOST_CHANNELS } from '../../../bridge/channels';
import { registerApplicationHostIpc } from '../ipc';
import type { DesktopApplicationProcess } from '../process';

type Handler = (event: { sender: object }, ...args: unknown[]) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  showOpenDialog: vi.fn(),
  openPathOrThrow: vi.fn(),
  createFromPath: vi.fn()
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => [])
  },
  dialog: { showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
  nativeImage: {
    createFromPath: mocks.createFromPath
  }
}));

vi.mock('../../infra/security/trusted-ipc', () => ({
  handleTrustedIpc: vi.fn((channel: string, handler: Handler) => {
    mocks.handlers.set(channel, handler);
  })
}));

vi.mock('../../infra/electron/dialog', () => ({
  showOpenDialog: mocks.showOpenDialog
}));

vi.mock('../../infra/electron/shell', () => ({
  openPathOrThrow: mocks.openPathOrThrow
}));

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chaptale-desktop-att-ipc-'));
  mocks.handlers.clear();
  mocks.showOpenDialog.mockReset();
  mocks.openPathOrThrow.mockReset();
  mocks.createFromPath.mockReset();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function createFakeHost(locateResult?: { path: string }) {
  const agentRequest = vi.fn(async (method: string) => {
    if (method === 'locateAttachment' || method === 'locateStagedImage') return locateResult;
    return undefined;
  });
  const host = {
    agent: { request: agentRequest, subscribe: () => () => undefined },
    creation: { request: vi.fn(), subscribe: () => () => undefined },
    onExit: () => () => undefined
  } as unknown as DesktopApplicationProcess;
  registerApplicationHostIpc(host);
  return { agentRequest };
}

describe('桌面端会话附件 IPC 桥接', () => {
  it('selectAttachments 返回选中文件的路径、名称、体积与图片缩略图，取消返回 null', async () => {
    createFakeHost();
    const noteFile = join(root, 'notes.txt');
    const imageFile = join(root, 'sketch.png');
    await writeFile(noteFile, 'hello world');
    await writeFile(imageFile, Buffer.from([137, 80, 78, 71]));

    mocks.createFromPath.mockReturnValue({
      isEmpty: () => false,
      getSize: () => ({ width: 256, height: 128 }),
      resize: () => ({ toDataURL: () => 'data:image/png;base64,thumb' })
    });
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [noteFile, imageFile] });

    const handler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.selectAttachments)!;
    const selected = await handler({ sender: {} });
    expect(selected).toEqual([
      { path: noteFile, name: 'notes.txt', size: 11 },
      { path: imageFile, name: 'sketch.png', size: 4, previewDataUrl: 'data:image/png;base64,thumb' }
    ]);

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await handler({ sender: {} })).toBeNull();
  });

  it('readAttachment 与 openAttachment 经宿主 locateAttachment 校验后再读盘或调用系统打开', async () => {
    const targetFile = join(root, 'ref.txt');
    await writeFile(targetFile, '附件正文');
    const { agentRequest } = createFakeHost({ path: targetFile });

    const readHandler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.readAttachment)!;
    const openHandler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.openAttachment)!;

    const bytes = (await readHandler({ sender: {} }, { id: 's-1', attachmentId: 'att-1' })) as Buffer;
    expect(bytes.toString('utf8')).toBe('附件正文');
    expect(agentRequest).toHaveBeenCalledWith('locateAttachment', { id: 's-1', attachmentId: 'att-1' });

    await openHandler({ sender: {} }, { id: 's-1', attachmentId: 'att-1' });
    expect(mocks.openPathOrThrow).toHaveBeenCalledWith(targetFile);

    await expect(readHandler({ sender: {} }, { id: '', attachmentId: 'att-1' })).rejects.toThrow('附件参数无效');
    await expect(openHandler({ sender: {} }, null)).rejects.toThrow('附件参数无效');
  });

  it('readStagedImage 与 openStagedImage 经 locateStagedImage 校验后读盘或系统打开，并拒绝非法参数', async () => {
    const targetFile = join(root, 'staged.png');
    await writeFile(targetFile, Buffer.from([137, 80, 78, 71, 13, 10]));
    const { agentRequest } = createFakeHost({ path: targetFile });

    const readHandler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.readStagedImage)!;
    const openHandler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.openStagedImage)!;

    const bytes = (await readHandler({ sender: {} }, { workId: 'w-1', imageId: 'img-1' })) as Buffer;
    expect(bytes.equals(Buffer.from([137, 80, 78, 71, 13, 10]))).toBe(true);
    expect(agentRequest).toHaveBeenCalledWith('locateStagedImage', { workId: 'w-1', imageId: 'img-1' });

    await openHandler({ sender: {} }, { workId: 'w-1', imageId: 'img-1' });
    expect(mocks.openPathOrThrow).toHaveBeenCalledWith(targetFile);

    await expect(readHandler({ sender: {} }, { workId: '', imageId: 'img-1' })).rejects.toThrow('暂存图片参数无效');
    await expect(openHandler({ sender: {} }, { workId: 'w-1', imageId: '' })).rejects.toThrow('暂存图片参数无效');
  });

  it('selectReferenceImages 使用图片过滤器多选并返回缩略图，取消返回 null', async () => {
    createFakeHost();
    const imageFile = join(root, 'ref.webp');
    await writeFile(imageFile, Buffer.from([82, 73, 70, 70]));
    mocks.createFromPath.mockReturnValue({
      isEmpty: () => false,
      getSize: () => ({ width: 64, height: 64 }),
      resize: () => ({ toDataURL: () => 'data:image/png;base64,unused' }),
      toDataURL: () => 'data:image/png;base64,refthumb'
    });
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [imageFile] });

    const handler = mocks.handlers.get(APPLICATION_HOST_CHANNELS.agent.selectReferenceImages)!;
    const selected = await handler({ sender: {} });
    expect(selected).toEqual([
      { path: imageFile, name: 'ref.webp', size: 4, previewDataUrl: 'data:image/png;base64,refthumb' }
    ]);
    expect(mocks.showOpenDialog).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
      })
    );

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await handler({ sender: {} })).toBeNull();
  });
});

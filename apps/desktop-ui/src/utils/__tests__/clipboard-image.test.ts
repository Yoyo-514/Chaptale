import { afterEach, describe, expect, it, vi } from 'vitest';

import { copyImageBlobToClipboard } from '../clipboard-image';

const samplePng = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

const originalClipboard = navigator.clipboard;
const originalClipboardItem = globalThis.ClipboardItem;

afterEach(() => {
  delete (window as { chaptaleDesktop?: unknown }).chaptaleDesktop;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: originalClipboard
  });
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    value: originalClipboardItem
  });
  vi.restoreAllMocks();
});

describe('copyImageBlobToClipboard', () => {
  it('桌面端将 PNG/JPEG 图片字节直接交给主进程 copyImage 通道', async () => {
    const copyImage = vi.fn<(data: Uint8Array) => Promise<void>>(async () => undefined);
    Object.defineProperty(window, 'chaptaleDesktop', {
      configurable: true,
      value: { copyImage }
    });

    await copyImageBlobToClipboard(new Blob([samplePng], { type: 'image/png' }));

    expect(copyImage).toHaveBeenCalledTimes(1);
    const passed = copyImage.mock.calls[0]![0];
    expect(Array.from(passed)).toEqual(Array.from(samplePng));
  });

  it('无桌面 API 时回退到浏览器 ClipboardItem 写入 PNG', async () => {
    class FakeClipboardItem {
      readonly items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    const write = vi.fn<(items: FakeClipboardItem[]) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write }
    });
    Object.defineProperty(globalThis, 'ClipboardItem', {
      configurable: true,
      value: FakeClipboardItem
    });

    const blob = new Blob([samplePng], { type: 'image/png' });
    await copyImageBlobToClipboard(blob);

    expect(write).toHaveBeenCalledTimes(1);
    const entries = write.mock.calls[0]![0];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.items['image/png']).toBe(blob);
  });

  it('既无桌面 API 也无浏览器图片剪贴板支持时抛出明确错误', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined
    });

    await expect(copyImageBlobToClipboard(new Blob([samplePng], { type: 'image/png' }))).rejects.toThrow(
      '当前环境不支持复制图片到剪贴板'
    );
  });
});

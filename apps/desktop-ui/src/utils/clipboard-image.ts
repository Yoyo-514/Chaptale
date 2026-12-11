import { getDesktopApi, hasDesktopApi } from './desktop-api';

const nativeImageMimeTypes = new Set(['image/png', 'image/jpeg']);

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

/** 将 WebP/GIF 等非常见剪贴板格式转换为 PNG，避免 Electron nativeImage 或 ClipboardItem 拒收。 */
async function convertImageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  if (typeof document === 'undefined') throw new Error('当前环境无法转换图片格式');
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.addEventListener('load', () => resolve(element), { once: true });
      element.addEventListener('error', () => reject(new Error('无法解码图片数据')), { once: true });
      element.src = url;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width <= 0 || height <= 0) throw new Error('图片尺寸无效');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建图片转换上下文');
    ctx.drawImage(img, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => {
        if (result) resolve(result);
        else reject(new Error('无法编码 PNG 图片'));
      }, 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 将图片 Blob 本体写入系统剪贴板。
 * 桌面环境优先经主进程 Electron clipboard.writeImage 写入；浏览器与单测环境回退到 ClipboardItem。
 */
export async function copyImageBlobToClipboard(blob: Blob): Promise<void> {
  const desktopCopy = hasDesktopApi() ? getDesktopApi().copyImage : undefined;
  if (desktopCopy) {
    const mime = blob.type.toLowerCase();
    if (nativeImageMimeTypes.has(mime)) {
      await desktopCopy(await blobToUint8Array(blob));
      return;
    }
    if (mime) {
      const pngBlob = await convertImageBlobToPng(blob);
      await desktopCopy(await blobToUint8Array(pngBlob));
      return;
    }
    // 未显式声明 MIME 时先尝试原生直解（PNG/JPEG 无需重编码），失败再转 PNG 重试。
    try {
      await desktopCopy(await blobToUint8Array(blob));
      return;
    } catch {
      const pngBlob = await convertImageBlobToPng(blob);
      await desktopCopy(await blobToUint8Array(pngBlob));
      return;
    }
  }

  if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
    const pngBlob = blob.type.toLowerCase() === 'image/png' ? blob : await convertImageBlobToPng(blob);
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return;
  }

  throw new Error('当前环境不支持复制图片到剪贴板');
}

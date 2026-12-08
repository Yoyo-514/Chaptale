import { Marked, Renderer } from 'marked';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]!);
}

/**
 * 与桌面端一致的 Markdown 输出安全策略：
 * 转义所有原始 HTML，仅对链接/图片放行白名单协议，避免将模型输出直接注入为可执行 HTML。
 */
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_IMAGE_PROTOCOLS = new Set(['http:', 'https:', 'data:']);

function isSafeUrl(href: string, protocols: Set<string>): boolean {
  try {
    return protocols.has(new URL(href, 'https://chaptale.invalid').protocol);
  } catch {
    return false;
  }
}

const renderer = new Renderer();
renderer.html = token => escapeHtml(token.raw);

const renderTable = renderer.table.bind(renderer);
renderer.table = token => `<div class="md-table-wrap">${renderTable(token)}</div>`;

const renderLink = renderer.link.bind(renderer);
renderer.link = token => {
  if (!isSafeUrl(token.href, SAFE_LINK_PROTOCOLS)) return escapeHtml(token.text);
  return renderLink(token).replace(/^<a /, '<a target="_blank" rel="noopener noreferrer" ');
};

const renderImage = renderer.image.bind(renderer);
renderer.image = token =>
  isSafeUrl(token.href, SAFE_IMAGE_PROTOCOLS) && !/^data:(?!image\/)/i.test(token.href.trim())
    ? renderImage(token)
    : escapeHtml(token.text || '');

const markdown = new Marked().setOptions({
  breaks: true,
  gfm: true,
  renderer
});

const MAX_CACHE_CHARS = 1024 * 1024;
const cache = new Map<string, string>();
let cachedChars = 0;

export function renderSafeMarkdown(content: string): string {
  const hit = cache.get(content);
  if (hit !== undefined) return hit;

  const html = markdown.parse(content, { async: false });
  if (content.length + html.length < MAX_CACHE_CHARS) {
    cache.set(content, html);
    cachedChars += content.length + html.length;
    while (cachedChars > MAX_CACHE_CHARS && cache.size > 0) {
      const [oldestKey, oldestValue] = cache.entries().next().value!;
      cachedChars -= oldestKey.length + oldestValue.length;
      cache.delete(oldestKey);
    }
  }
  return html;
}

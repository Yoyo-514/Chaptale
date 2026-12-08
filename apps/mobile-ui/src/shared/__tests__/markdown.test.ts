import { describe, expect, it } from 'vitest';

import { renderSafeMarkdown } from '../markdown.ts';

describe('renderSafeMarkdown', () => {
  it('转义原始 HTML 标签，阻止脚本和事件处理器注入', () => {
    const html = renderSafeMarkdown('<script>alert(1)</script><img src=x onerror="alert(2)">');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('拦截不安全协议链接并放行安全外链', () => {
    const bad = renderSafeMarkdown('[点我](javascript:alert(1)) 与 [坏数据](data:text/html;base64,PHNjcmlwdD4=)');
    expect(bad).not.toContain('javascript:');
    expect(bad).not.toContain('<a ');

    const good = renderSafeMarkdown('[文档](https://example.com/docs)');
    expect(good).toContain('href="https://example.com/docs"');
    expect(good).toContain('target="_blank"');
    expect(good).toContain('rel="noopener noreferrer"');
  });

  it('允许 data:image 图片并拦截非图片 data URI', () => {
    const okImg = renderSafeMarkdown('![封面](data:image/png;base64,AAAA)');
    expect(okImg).toContain('<img ');
    expect(okImg).toContain('src="data:image/png;base64,AAAA"');

    const badImg = renderSafeMarkdown('![恶意](javascript:alert(1))');
    expect(badImg).not.toContain('<img');
  });
});

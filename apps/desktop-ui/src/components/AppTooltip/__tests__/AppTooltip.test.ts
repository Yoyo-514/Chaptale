import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h } from 'vue';

import AppTooltip from '../AppTooltip.vue';

let wrapper: VueWrapper | undefined;

function mountTooltip(text: string | undefined) {
  wrapper = mount(AppTooltip, {
    props: { text },
    slots: { default: () => h('button', { type: 'button' }, '接受') },
    attachTo: document.body
  });
  return wrapper;
}

/** 键盘聚焦立即弹出，不经过悬停延迟。触发节点就是插槽里的按钮本身。 */
async function focusByKeyboard() {
  const button = document.body.querySelector('button')!;
  // 测试环境里派发的 focus 不会命中 :focus-visible，这里代表“焦点来自键盘”。
  vi.spyOn(button, 'matches').mockReturnValue(true);
  button.dispatchEvent(new FocusEvent('focus'));
  // reka-ui 2.12 起 TooltipContent 通过 defineAsyncComponent 懒加载，需要等异步模块解析完成。
  await flushPromises();
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  document.body.innerHTML = '';
});

describe('AppTooltip', () => {
  it('键盘聚焦触发节点时显示文字', async () => {
    mountTooltip('请先处理冲突');

    await focusByKeyboard();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-slot="app-tooltip-content"]')?.textContent).toContain('请先处理冲突');
    });
  });

  it('没有文字时不弹出', async () => {
    mountTooltip(undefined);

    await focusByKeyboard();

    expect(document.body.querySelector('[data-slot="app-tooltip-content"]')).toBeNull();
  });
});

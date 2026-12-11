import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSettingsStore } from '@/features/settings';
import { useWorkbenchStore } from '@/features/workbench';

import ActivityBar from '../ActivityBar.vue';

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('ActivityBar', () => {
  it('作品导航默认选中，可切换全作品搜索与图像生成入口', async () => {
    const wrapper = mount(ActivityBar);
    const explorer = wrapper.get('button[aria-label="作品"]');
    const search = wrapper.get('button[aria-label="全作品搜索"]');
    const images = wrapper.get('button[aria-label="图像生成"]');
    expect(explorer.attributes('aria-pressed')).toBe('true');
    await search.trigger('click');
    expect(search.attributes('aria-pressed')).toBe('true');
    expect(explorer.attributes('aria-pressed')).toBe('false');
    await images.trigger('click');
    expect(images.attributes('aria-pressed')).toBe('true');
    expect(search.attributes('aria-pressed')).toBe('false');
    await explorer.trigger('click');
    expect(explorer.attributes('aria-pressed')).toBe('true');
    expect(images.attributes('aria-pressed')).toBe('false');
  });

  it('活动栏底部依次放置会话与设置入口，切换协作栏随实际布局变化', async () => {
    const wrapper = mount(ActivityBar);
    const navigation = useWorkbenchStore();
    const secondaryLabels = wrapper
      .findAll('.activity-bar-secondary button')
      .map(item => item.attributes('aria-label'));
    expect(secondaryLabels).toEqual(['会话', '打开设置']);
    const button = wrapper.get('button[aria-label="会话"]');
    await button.trigger('click');
    expect(navigation.auxiliaryOpen).toBe(true);
    expect(button.attributes('aria-pressed')).toBe('true');
    await button.trigger('click');
    expect(navigation.auxiliaryOpen).toBe(false);
    expect(button.attributes('aria-pressed')).toBe('false');
  });

  it('从活动栏打开设置', async () => {
    const settingsStore = useSettingsStore();
    const openPanel = vi.spyOn(settingsStore, 'openPanel').mockImplementation(() => undefined);

    const wrapper = mount(ActivityBar);
    await wrapper.get('button[aria-label="打开设置"]').trigger('click');

    expect(wrapper.attributes('aria-label')).toBe('应用活动栏');
    expect(openPanel).toHaveBeenCalled();
  });
});

import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useSettingsStore } from '@/features/settings';

import WritingSettings from '../settings/WritingSettings.vue';

const updateSettings = vi.fn();

beforeEach(() => {
  setActivePinia(createPinia());
  updateSettings.mockReset();
  updateSettings.mockResolvedValue({
    settings: {
      version: 1,
      theme: 'light',
      checkUpdatesOnStartup: false,
      editor: { autoSave: false, wordCountMode: 'characters' }
    },
    paths: { rootDir: 'root', settingsPath: 'settings.json' }
  });
  window.chaptaleDesktop = {
    settings: {
      getState: async () => ({
        settings: {
          version: 1,
          theme: 'light',
          checkUpdatesOnStartup: false,
          editor: { autoSave: false, wordCountMode: 'words' }
        },
        paths: { rootDir: 'root', settingsPath: 'settings.json' }
      }),
      update: updateSettings
    }
  } as unknown as NonNullable<typeof window.chaptaleDesktop>;
  useSettingsStore().state = {
    settings: {
      version: 1,
      theme: 'light',
      checkUpdatesOnStartup: false,
      editor: { autoSave: false, wordCountMode: 'words' }
    },
    paths: { rootDir: 'root', settingsPath: 'settings.json' }
  };
});

afterEach(() => {
  delete window.chaptaleDesktop;
});

it('写作设置展示字数统计口径并可切换保存', async () => {
  const wrapper = mount(WritingSettings, { attachTo: document.body });
  await flushPromises();

  const trigger = wrapper.find('[aria-labelledby="writing-word-count-mode-title"]');
  expect(trigger.text()).toContain('含标点按词');
  expect(wrapper.text()).toContain('Markdown 文稿自动忽略排版标记');

  await trigger.trigger('keydown', { key: 'Enter' });
  await flushPromises();

  const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  const charOption = options.find(item => item.textContent?.includes('非空白全字符'))!;
  charOption.click();
  await flushPromises();

  expect(updateSettings).toHaveBeenCalledWith({ editor: { wordCountMode: 'characters' } });
  expect(trigger.text()).toContain('非空白全字符');

  wrapper.unmount();
});

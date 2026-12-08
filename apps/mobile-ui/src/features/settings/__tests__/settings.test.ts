import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';

import type { ModelDiscovery, ProviderSave, ProviderView } from '@chaptale/agent-host/protocol';

import { disposeBackForTest, disposeKeyboardForTest, setHostForTest } from '@/platform';
import { createBaseHostState, createFakeHost } from '@/test-utils/mock-host.ts';

import { SettingsView } from '../index.ts';

describe('settings 模块核心行为', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    setHostForTest(null);
    disposeKeyboardForTest();
    disposeBackForTest();
  });

  it('编辑已有供应商时自动拉取模型传入正确 id，保存保留未展示的原生字段', async () => {
    const existing: ProviderView = {
      id: 'custom-ai',
      hasApiKey: true,
      config: {
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        headers: { 'X-Custom-Header': 'keep-me' },
        models: [{ id: 'model-a', name: 'Model A', contextWindow: 128000 }]
      }
    };

    const captured: { discovery: ModelDiscovery | null; saved: ProviderSave | null } = {
      discovery: null,
      saved: null
    };

    const host = createFakeHost({
      onAgent(method, input) {
        if (method === 'state') return createBaseHostState();
        if (method === 'providers') return [existing];
        if (method === 'discoverModels') {
          captured.discovery = input as ModelDiscovery;
          return [{ id: 'model-b', name: 'Model B' }];
        }
        if (method === 'saveProvider') {
          captured.saved = input as ProviderSave;
          return undefined;
        }
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);

    const wrapper = mount(SettingsView, { props: { initialPage: 'providers' }, attachTo: document.body });
    await new Promise(resolve => setTimeout(resolve, 10));
    await nextTick();

    // 进入供应商编辑页
    const providerRow = wrapper.findAll('button').find(btn => btn.text().includes('custom-ai'))!;
    await providerRow.trigger('click');
    await nextTick();

    // 点击“自动获取模型”验证使用协议字段 id 而非错误字段名
    const fetchBtn = wrapper.findAll('button').find(btn => btn.text().includes('自动获取模型'))!;
    await fetchBtn.trigger('click');
    await nextTick();

    expect(captured.discovery).toMatchObject({
      id: 'custom-ai',
      api: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      headers: { 'X-Custom-Header': 'keep-me' }
    });

    // 点选新拉取到的模型并保存
    const fetchedRow = wrapper.findAll('button').find(btn => btn.text().includes('Model B'))!;
    await fetchedRow.trigger('click');
    await nextTick();

    const saveBtn = wrapper.findAll('button').find(btn => btn.text().trim() === '保存')!;
    await saveBtn.trigger('click');
    await nextTick();

    expect(captured.saved?.id).toBe('custom-ai');
    expect(captured.saved?.config.headers).toEqual({ 'X-Custom-Header': 'keep-me' });
    expect(captured.saved?.config.models?.map(m => m.id)).toEqual(['model-a', 'model-b']);
    expect(captured.saved?.config.models?.[0].contextWindow).toBe(128000);
    expect(captured.saved?.apiKey).toBeUndefined();

    wrapper.unmount();
  });
});

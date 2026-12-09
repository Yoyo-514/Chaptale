import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import type { ModelDiscovery, ProviderSave, ProviderView } from '@chaptale/agent-host/protocol';
import type { WorkPackageInfo } from '@chaptale/creation/contracts';

import {
  disposeBackForTest,
  disposeKeyboardForTest,
  setHostForTest,
  setWorkPackageBridgeForTest,
  type WorkPackageBridge
} from '@/platform';
import { createBaseHostState, createFakeHost, createSampleWork } from '@/test-utils/mock-host.ts';

import { SettingsView } from '../index.ts';

async function flushUi() {
  await new Promise(resolve => setTimeout(resolve, 10));
  await nextTick();
}

function createFakeWorkPackageBridge(overrides: Partial<WorkPackageBridge> = {}) {
  const bridge: WorkPackageBridge = {
    pickWorkPackage: vi.fn(async () => ({ cancelled: true as const })),
    prepareWorkPackageExport: vi.fn(async ({ fileName }) => ({
      path: `/cache/work-packages/export-1/${fileName}`,
      fileName
    })),
    saveExportedWorkPackage: vi.fn(async () => ({ cancelled: false })),
    shareWorkPackage: vi.fn(async () => undefined),
    discardTempWorkPackage: vi.fn(async () => undefined),
    ...overrides
  };
  return bridge;
}

describe('settings 模块核心行为', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    setHostForTest(null);
    setWorkPackageBridgeForTest(null);
    disposeKeyboardForTest();
    disposeBackForTest();
    document.body.innerHTML = '';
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
    await flushUi();

    const providerRow = wrapper.findAll('button').find(btn => btn.text().includes('custom-ai'))!;
    await providerRow.trigger('click');
    await nextTick();

    const fetchBtn = wrapper.findAll('button').find(btn => btn.text().includes('自动获取模型'))!;
    await fetchBtn.trigger('click');
    await nextTick();

    expect(captured.discovery).toMatchObject({
      id: 'custom-ai',
      api: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      headers: { 'X-Custom-Header': 'keep-me' }
    });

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

  it('可编辑单个模型的上下文、最大输出、思考与图片输入参数，以及高级配置 JSON', async () => {
    const existing: ProviderView = {
      id: 'deepseek',
      hasApiKey: true,
      config: {
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [{ id: 'deepseek-reasoner', name: 'DeepSeek R1' }]
      }
    };

    const savedList: ProviderSave[] = [];
    const host = createFakeHost({
      onAgent(method, input) {
        if (method === 'state') return createBaseHostState();
        if (method === 'providers') return [existing];
        if (method === 'saveProvider') {
          savedList.push(input as ProviderSave);
          return undefined;
        }
        throw new Error(`unexpected ${method}`);
      }
    });

    setHostForTest(host.clients);

    const wrapper = mount(SettingsView, { props: { initialPage: 'providers' }, attachTo: document.body });
    await flushUi();

    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('deepseek'))!
      .trigger('click');
    await nextTick();

    // 展开模型卡片编辑参数
    const modelHead = wrapper.findAll('button').find(btn => btn.text().includes('DeepSeek R1'))!;
    await modelHead.trigger('click');
    await nextTick();

    const inputs = wrapper.findAll('.model-body input');
    // 0: 模型 ID, 1: 显示名称, 2: 上下文长度, 3: 最大输出长度, 4: 支持思考, 5: 支持图片输入
    await inputs[1].setValue('深度思考模型');
    await inputs[2].setValue('64000');
    await inputs[3].setValue('8192');
    await inputs[4].setValue(true);
    await inputs[5].setValue(true);
    await nextTick();

    // 打开高级配置 JSON，先输入非法 JSON 验证拦截
    const jsonToggle = wrapper.findAll('button').find(btn => btn.text().includes('高级配置（JSON）'))!;
    await jsonToggle.trigger('click');
    await nextTick();

    const textarea = wrapper.find('textarea[aria-label="高级配置 JSON"]');
    const currentJson = JSON.parse((textarea.element as HTMLTextAreaElement).value) as Record<string, unknown>;
    expect(currentJson.models).toEqual([
      {
        id: 'deepseek-reasoner',
        name: '深度思考模型',
        contextWindow: 64000,
        maxTokens: 8192,
        reasoning: true,
        input: ['text', 'image']
      }
    ]);

    await textarea.setValue('{ invalid json');
    await wrapper
      .findAll('button')
      .find(btn => btn.text().trim() === '保存')!
      .trigger('click');
    await nextTick();
    expect(savedList).toHaveLength(0);
    expect(wrapper.text()).toContain('JSON 格式错误');

    // 写入合法 compat 与 headers 后直接点击保存
    await textarea.setValue(
      JSON.stringify({
        ...currentJson,
        headers: { 'X-Trace': 'mobile' },
        compat: { thinkingFormat: 'deepseek' }
      })
    );
    await wrapper
      .findAll('button')
      .find(btn => btn.text().trim() === '保存')!
      .trigger('click');
    await flushUi();

    expect(savedList).toHaveLength(1);
    expect(savedList[0].config).toMatchObject({
      api: 'openai-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      headers: { 'X-Trace': 'mobile' },
      compat: { thinkingFormat: 'deepseek' },
      models: [
        {
          id: 'deepseek-reasoner',
          name: '深度思考模型',
          contextWindow: 64000,
          maxTokens: 8192,
          reasoning: true,
          input: ['text', 'image']
        }
      ]
    });

    wrapper.unmount();
  });

  it('正在生成内容的模型不可在编辑页被移除', async () => {
    const existing: ProviderView = {
      id: 'openai',
      hasApiKey: true,
      config: {
        api: 'openai-completions',
        models: [{ id: 'gpt-4.1', name: 'GPT-4.1' }]
      }
    };

    const host = createFakeHost({
      onAgent(method) {
        if (method === 'state') return createBaseHostState();
        if (method === 'providers') return [existing];
        throw new Error(`unexpected ${method}`);
      }
    });
    setHostForTest(host.clients);

    const wrapper = mount(SettingsView, {
      props: { initialPage: 'providers', runningModels: ['openai/gpt-4.1'] },
      attachTo: document.body
    });
    await flushUi();

    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('openai'))!
      .trigger('click');
    await nextTick();

    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('GPT-4.1'))!
      .trigger('click');
    await nextTick();

    const removeBtn = wrapper.find('button[aria-label="移除模型 GPT-4.1"]');
    expect((removeBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(wrapper.text()).toContain('正在生成内容');

    wrapper.unmount();
  });

  it('作品包导出支持保存文件（并清理临时文件）与系统分享（保留供分享读取）', async () => {
    const work = createSampleWork({ id: 'work-1', title: '长夜行' });
    const bridge = createFakeWorkPackageBridge();
    setWorkPackageBridgeForTest(bridge);

    const host = createFakeHost({
      onAgent(method) {
        if (method === 'state') return createBaseHostState();
        if (method === 'providers') return [];
        throw new Error(`unexpected ${method}`);
      },
      onCreation(method, input) {
        if (method === 'exportWorkPackage') {
          expect(input).toMatchObject({ workId: 'work-1' });
          return { ok: true, value: { sessions: 3 } };
        }
        throw new Error(`unexpected creation ${method}`);
      }
    });
    setHostForTest(host.clients);

    const wrapper = mount(SettingsView, {
      props: { initialPage: 'home', works: [work], activeWorkId: 'work-1' },
      attachTo: document.body
    });
    await flushUi();

    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('作品包导入与导出'))!
      .trigger('click');
    await nextTick();

    // 1. 保存文件
    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('保存文件'))!
      .trigger('click');
    await flushUi();

    expect(bridge.prepareWorkPackageExport).toHaveBeenCalledWith({ fileName: '长夜行.chaptale' });
    expect(bridge.saveExportedWorkPackage).toHaveBeenCalledWith({
      path: '/cache/work-packages/export-1/长夜行.chaptale',
      fileName: '长夜行.chaptale'
    });
    expect(bridge.discardTempWorkPackage).toHaveBeenCalledWith({
      path: '/cache/work-packages/export-1/长夜行.chaptale'
    });
    expect(wrapper.text()).toContain('已保存《长夜行》作品包（含 3 个会话）');

    // 2. 分享（不立即清理临时文件）
    vi.mocked(bridge.discardTempWorkPackage).mockClear();
    await wrapper
      .findAll('button')
      .find(btn => btn.text().trim() === '分享')!
      .trigger('click');
    await flushUi();

    expect(bridge.shareWorkPackage).toHaveBeenCalledWith({
      path: '/cache/work-packages/export-1/长夜行.chaptale',
      title: '长夜行.chaptale'
    });
    expect(bridge.discardTempWorkPackage).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('已调起系统分享《长夜行》（含 3 个会话）');

    wrapper.unmount();
  });

  it('导入已存在作品包时弹出冲突确认并经 agent.importWorkPackage 执行覆盖或副本导入', async () => {
    const existingWork = createSampleWork({ id: 'work-1', title: '长夜行' });
    const packageInfo: WorkPackageInfo = {
      work: existingWork,
      exists: true,
      summary: { manuscripts: 5, resources: 2, images: 1 }
    };
    const bridge = createFakeWorkPackageBridge({
      pickWorkPackage: vi.fn(async () => ({
        cancelled: false as const,
        path: '/cache/work-packages/import-1.chaptale',
        name: '长夜行.chaptale'
      }))
    });
    setWorkPackageBridgeForTest(bridge);

    const importedCalls: { path: string; asCopy: boolean }[] = [];
    const host = createFakeHost({
      onAgent(method, input) {
        if (method === 'state') return createBaseHostState();
        if (method === 'providers') return [];
        if (method === 'importWorkPackage') {
          const payload = input as { commandId: string; path: string; asCopy: boolean };
          importedCalls.push({ path: payload.path, asCopy: payload.asCopy });
          return {
            work: payload.asCopy ? { ...existingWork, id: 'work-copy', title: '长夜行（副本）' } : existingWork,
            files: []
          };
        }
        throw new Error(`unexpected ${method}`);
      },
      onCreation(method) {
        if (method === 'inspectWorkPackage') return { ok: true, value: packageInfo };
        throw new Error(`unexpected creation ${method}`);
      }
    });
    setHostForTest(host.clients);

    const wrapper = mount(SettingsView, {
      props: {
        initialPage: 'home',
        works: [existingWork],
        activeWorkId: 'work-1',
        activeWorkDirty: true
      },
      attachTo: document.body
    });
    await flushUi();

    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('作品包导入与导出'))!
      .trigger('click');
    await nextTick();

    // 选择同 ID 作品包 → 弹出冲突 BottomSheet（Teleport 到 body）
    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('选择 .chaptale 文件导入'))!
      .trigger('click');
    await flushUi();

    expect(document.body.textContent).toContain('作品库中已有同一部作品');
    expect(document.body.textContent).toContain('5 篇正文 · 2 份资料 · 1 张图片');
    expect(document.body.textContent).toContain('有未保存改动');

    // 选择“覆盖原作品”
    const overwriteBtn = [...document.body.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === '覆盖原作品'
    )!;
    overwriteBtn.click();
    await flushUi();

    expect(importedCalls).toEqual([{ path: '/cache/work-packages/import-1.chaptale', asCopy: false }]);
    expect(bridge.discardTempWorkPackage).toHaveBeenCalledWith({ path: '/cache/work-packages/import-1.chaptale' });
    expect(wrapper.emitted('workImported')).toEqual([[{ work: existingWork, replaced: true }]]);
    expect(wrapper.text()).toContain('已覆盖导入《长夜行》');

    // 再次导入并取消 → 仅清理临时文件，不触发 importWorkPackage
    vi.mocked(bridge.discardTempWorkPackage).mockClear();
    await wrapper
      .findAll('button')
      .find(btn => btn.text().includes('选择 .chaptale 文件导入'))!
      .trigger('click');
    await flushUi();

    const cancelBtn = [...document.body.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '取消')!;
    cancelBtn.click();
    await flushUi();

    expect(importedCalls).toHaveLength(1);
    expect(bridge.discardTempWorkPackage).toHaveBeenCalledWith({ path: '/cache/work-packages/import-1.chaptale' });

    wrapper.unmount();
  });
});

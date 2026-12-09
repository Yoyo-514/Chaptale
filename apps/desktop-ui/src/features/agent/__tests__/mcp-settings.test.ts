import { flushPromises, mount } from '@vue/test-utils';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHostApplication } from '@chaptale/agent-host/application';
import type { HostCommand, HostCommands, ManagedMcpServerView } from '@chaptale/agent-host/protocol';
import { CreationApplication } from '@chaptale/creation/application';
import type { ChaptaleDesktopApi } from '@chaptale/desktop/bridge';
import { openCreationStorage } from '@chaptale/storage';

import { AppSelect } from '@/components/AppSelect';
import { useCreationStore } from '@/features/creation';
import { SettingsSidebar, useSettingsStore } from '@/features/settings';

import { McpSettings } from '../settings/mcp';
import McpServerRow from '../settings/mcp/components/McpServerRow.vue';

/** 只应答握手、工具列表的最小 stdio MCP 服务；声明资源能力。 */
const MCP_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'wiki', version: '1.0.0' }
      }
    });
  } else if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        tools: [{ name: 'search', description: '检索词条', inputSchema: { type: 'object', properties: {} } }]
      }
    });
  } else {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

/** 启动服务进程、建立连接的耗时随机器负载变化，等待时间放宽。 */
const settled = (assertion: () => void | Promise<void>) => vi.waitFor(assertion, { timeout: 15_000 });

async function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}

function findBodyButton(text: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find(item => item.textContent?.trim() === text);
}

describe('设置面板中的 MCP 服务页', () => {
  let root: string | undefined;

  afterEach(async () => {
    delete (window as { chaptaleDesktop?: unknown }).chaptaleDesktop;
    document.body.innerHTML = '';
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      root = undefined;
    }
  });

  it('以表单为主完成添加、编辑、密码显隐、JSON 导入、作品轻量覆盖与还原、删除及折叠原生 JSON 修复', async () => {
    root = await mkdtemp(join(tmpdir(), 'chaptale-mcp-settings-'));
    const creation = new CreationApplication(await openCreationStorage({ rootDir: join(root, 'creation') }));
    const host = await createHostApplication({
      cwd: join(root, 'work'),
      agentDir: join(root, 'agent'),
      configDir: join(root, 'config'),
      sessionDir: join(root, 'sessions'),
      settingsFile: join(root, 'config', 'settings.json'),
      creation
    });
    const createdWork = creation.executeAuthor({
      method: 'createWork',
      input: { commandId: randomUUID(), title: '山海卷', kind: 'novel' }
    });
    if (!createdWork.ok) throw new Error(createdWork.error.message);
    const work = createdWork.value;
    const script = join(root, 'wiki-server.cjs');
    await writeFile(script, MCP_SERVER_SCRIPT, 'utf8');

    const agentClient: ChaptaleDesktopApi['agentHost'] = {
      request: async <K extends keyof HostCommands>(method: K, input: HostCommands[K]['input']) =>
        (await host.execute({ method, input: structuredClone(input) } as HostCommand)) as HostCommands[K]['output'],
      subscribe: listener => host.subscribe(listener),
      onDisconnected: () => () => {}
    };
    Object.defineProperty(window, 'chaptaleDesktop', {
      configurable: true,
      value: {
        agentHost: agentClient,
        creation: {
          request: (method: string, input: unknown) => creation.execute({ method, input } as never),
          subscribe: (listener: (event: unknown) => void) => creation.subscribe(listener as never),
          onDisconnected: () => () => {}
        }
      }
    });
    const servers = async (workId: string | null) =>
      (await host.execute({ method: 'getMcpState', input: { workId } })) as HostCommands['getMcpState']['output'];

    let wrapper: ReturnType<typeof mount<typeof McpSettings>> | undefined;
    try {
      const pinia = createPinia();
      setActivePinia(pinia);
      const creationStore = useCreationStore();
      creationStore.works = [work];
      creationStore.state.activeWorkId = work.id;

      const sidebar = mount(SettingsSidebar, { global: { plugins: [pinia] } });
      await sidebar
        .findAll('button')
        .find(button => button.text().includes('MCP 服务'))!
        .trigger('click');
      expect(useSettingsStore().activeSection).toBe('mcp');
      sidebar.unmount();

      const page = mount(McpSettings, { attachTo: document.body, global: { plugins: [pinia] } });
      wrapper = page;
      await settled(() => expect(page.text()).toContain('还没有服务'));

      // 默认折叠原生 mcp.json 文本框，首屏不直接露出 JSON 编辑区
      expect(page.find('textarea[aria-label="mcp.json 内容"]').exists()).toBe(false);

      // 1. 通过表单弹窗添加 stdio 服务（含环境变量遮罩切换与非法值留弹窗报错）
      findBodyButton('添加服务')!.click();
      await flushPromises();

      const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="服务名称"]')!;
      const cmdInput = document.body.querySelector<HTMLInputElement>('input[aria-label="启动命令"]')!;
      await setInputValue(nameInput, 'wiki');
      await setInputValue(cmdInput, process.execPath);

      findBodyButton('添加参数')!.click();
      await flushPromises();
      await setInputValue(document.body.querySelector<HTMLInputElement>('input[aria-label="启动参数 1"]')!, script);

      findBodyButton('添加变量')!.click();
      await flushPromises();
      const envKey = document.body.querySelector<HTMLInputElement>('input[aria-label="环境变量名称 1"]')!;
      const envVal = document.body.querySelector<HTMLInputElement>('input[aria-label="环境变量值 1"]')!;
      expect(envVal.type).toBe('password');
      document.body.querySelector<HTMLButtonElement>('button[aria-label="显示环境变量值 1"]')!.click();
      await flushPromises();
      expect(envVal.type).toBe('text');
      await setInputValue(envKey, 'WIKI_TOKEN');
      await setInputValue(envVal, '${LEAK}');

      // 宿主拦截 ${...} 占位符时，留在弹窗内提示错误
      findBodyButton('保存并连接')!.click();
      await settled(() => expect(document.body.textContent).toContain('不支持 "${...}" 环境变量占位符'));
      expect(document.body.querySelector('input[aria-label="服务名称"]')).not.toBeNull();

      // 改为合法字面值后保存，弹窗关闭并实时推送连接状态与工具
      await setInputValue(envVal, 'literal-token-123');
      findBodyButton('保存并连接')!.click();
      await settled(() => {
        expect(document.body.querySelector('input[aria-label="服务名称"]')).toBeNull();
        expect(page.text()).toContain('已连接，1 个工具');
        expect(page.text()).toContain('提供资源');
      });
      expect(page.get('.mcp-tools').text()).toContain('search');
      expect(page.get('.mcp-tools').text()).toContain('检索词条');

      // 2. 列表行快捷启停与暴露方式切换
      await page.get('[aria-label="启用 MCP 服务 wiki"]').trigger('click');
      await settled(() => expect(page.text()).toContain('已停用'));
      await page.get('[aria-label="启用 MCP 服务 wiki"]').trigger('click');
      await settled(() => expect(page.text()).toContain('已连接，1 个工具'));
      page.findComponent(AppSelect).vm.$emit('update:modelValue', 'direct');
      await settled(async () => expect((await servers(null)).servers[0]!.exposure).toBe('direct'));

      // 3. 切到作品页：调整全局服务生成轻量覆盖，可一键恢复跟随全局，并可点“前往全局编辑”跳转编辑
      await wrapper
        .findAll('[role="tab"]')
        .find(tab => tab.text() === '当前作品《山海卷》')!
        .trigger('mousedown', { button: 0 });
      await settled(() => expect(page.get('.settings-list-row').text()).toContain('全局'));
      expect(page.find('[aria-label="删除 MCP 服务 wiki"]').exists()).toBe(false);

      await page.get('[aria-label="启用 MCP 服务 wiki"]').trigger('click');
      await settled(() => expect(page.get('.settings-list-row').text()).toContain('已在本作品调整'));
      expect((await servers(work.id)).servers[0]).toMatchObject({ enabled: false, overriddenInWork: true });
      expect((await servers(null)).servers[0]).toMatchObject({ enabled: true });

      await page.get('[aria-label="恢复 MCP 服务 wiki 跟随全局"]').trigger('click');
      await settled(() => {
        expect(page.get('.settings-list-row').text()).not.toContain('已在本作品调整');
        expect(page.get('.settings-list-row').text()).toContain('已连接，1 个工具');
      });

      // 从作品页点“前往全局编辑”自动切回全局并打开只读名称的编辑弹窗
      await page.get('[aria-label="前往全局编辑 MCP 服务 wiki"]').trigger('click');
      await settled(() => {
        const editName = document.body.querySelector<HTMLInputElement>('input[aria-label="服务名称"]');
        expect(editName?.value).toBe('wiki');
        expect(editName?.readOnly).toBe(true);
      });
      await setInputValue(document.body.querySelector<HTMLInputElement>('input[aria-label="服务说明"]')!, '全局百科');
      findBodyButton('保存并连接')!.click();
      await settled(() => {
        expect(document.body.querySelector('input[aria-label="服务名称"]')).toBeNull();
        expect(page.text()).toContain('全局百科');
      });

      // 4. 从 JSON 导入远程服务，再删除它
      findBodyButton('从 JSON 导入')!.click();
      await flushPromises();
      const importArea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="粘贴 MCP 配置 JSON"]')!;
      await setInputValue(
        importArea,
        JSON.stringify({
          mcpServers: {
            remote_docs: { url: 'https://mcp.example.com/mcp', enabled: false }
          }
        })
      );
      await settled(() => expect(document.body.textContent).toContain('已识别 1 台服务'));
      findBodyButton('导入 1 台服务')!.click();
      await settled(() => expect(page.text()).toContain('remote_docs'));

      await page.get('[aria-label="删除 MCP 服务 remote_docs"]').trigger('click');
      await flushPromises();
      findBodyButton('删除')!.click();
      await settled(() => expect(page.text()).not.toContain('remote_docs'));

      // 5. 外部改坏 mcp.json 时，原生配置文件折叠区自动展开以便修复
      await writeFile(join(root, 'agent', 'mcp.json'), '{ broken json', 'utf8');
      findBodyButton('刷新')!.click();
      await settled(() => {
        expect(page.text()).toContain('JSON 语法错误');
        expect(page.find('textarea[aria-label="mcp.json 内容"]').exists()).toBe(true);
      });
      const rawEditor = page.get('textarea[aria-label="mcp.json 内容"]');
      await rawEditor.setValue(JSON.stringify({ mcpServers: {} }, null, 2));
      await page
        .findAll('button')
        .find(item => item.text() === '保存并连接')!
        .trigger('click');
      await settled(() => expect(page.text()).toContain('还没有服务'));
    } finally {
      wrapper?.unmount();
      await host.dispose();
      creation.close();
    }
  }, 60_000);

  it('远程服务按登录状态提供登录、粘贴跳转地址、取消登录与登出，并按层级显示管理按钮', async () => {
    const remote: ManagedMcpServerView = {
      name: 'docs',
      definedIn: 'global',
      transport: 'http',
      endpoint: 'https://mcp.example.com/mcp',
      enabled: true,
      exposure: 'codemode',
      config: {
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        exposure: 'codemode'
      },
      state: 'needs-auth',
      tools: [],
      hasResources: false,
      usesOAuth: true,
      hasStoredAuth: false
    };
    const wrapper = mount(McpServerRow, { props: { server: remote, level: 'global', busy: false } });
    const button = (label: string) => wrapper.findAll('button').find(item => item.text() === label);

    expect(wrapper.text()).toContain('需要登录');
    expect(wrapper.find('[aria-label="登出 MCP 服务 docs"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="编辑 MCP 服务 docs"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="删除 MCP 服务 docs"]').exists()).toBe(true);
    await button('登录')!.trigger('click');
    expect(wrapper.emitted('signIn')).toHaveLength(1);

    // 作品层查看全局服务：只提供“前往全局编辑”和已调整时的“恢复跟随全局”，不显示删除
    await wrapper.setProps({ level: 'work', server: { ...remote, overriddenInWork: true } });
    expect(wrapper.find('[aria-label="删除 MCP 服务 docs"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="前往全局编辑 MCP 服务 docs"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="恢复 MCP 服务 docs 跟随全局"]').exists()).toBe(true);
    await wrapper.get('[aria-label="前往全局编辑 MCP 服务 docs"]').trigger('click');
    await wrapper.get('[aria-label="恢复 MCP 服务 docs 跟随全局"]').trigger('click');
    expect(wrapper.emitted('editGlobal')).toHaveLength(1);
    expect(wrapper.emitted('resetOverride')).toHaveLength(1);

    // 等待浏览器回跳期间：不再显示登录按钮，可粘贴地址或取消
    await wrapper.setProps({
      level: 'global',
      server: { ...remote, signingIn: { authorizationUrl: 'https://mcp.example.com/authorize' } }
    });
    expect(button('登录')).toBeUndefined();
    expect(button('提交地址')!.attributes('disabled')).toBeDefined();
    await wrapper.get('input').setValue('  http://127.0.0.1:53124/callback?code=abc  ');
    await button('提交地址')!.trigger('click');
    expect(wrapper.emitted('submitRedirect')).toEqual([['http://127.0.0.1:53124/callback?code=abc']]);
    await button('取消登录')!.trigger('click');
    expect(wrapper.emitted('cancelSignIn')).toHaveLength(1);

    // 已登录并连接：只剩登出与重连
    await wrapper.setProps({ server: { ...remote, state: 'connected', hasStoredAuth: true } });
    await flushPromises();
    expect(button('登录')).toBeUndefined();
    await wrapper.get('[aria-label="登出 MCP 服务 docs"]').trigger('click');
    await wrapper.get('[aria-label="重连 MCP 服务 docs"]').trigger('click');
    expect(wrapper.emitted('signOut')).toHaveLength(1);
    expect(wrapper.emitted('reconnect')).toHaveLength(1);
    wrapper.unmount();
  });
});

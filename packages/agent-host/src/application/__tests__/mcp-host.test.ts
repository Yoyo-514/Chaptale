import {
  createAssistantMessageEventStream,
  getCurrentTools,
  InMemoryCredentialStore,
  type Context
} from '@earendil-works/pi-ai';
import { createReadToolDefinition, defineTool, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ManagedMcpSnapshot } from '../../protocol/index.ts';
import { EmbeddingConfiguration } from '../../retrieval/config.ts';
import { HostModelConfiguration } from '../../runtime/model-configuration.ts';
import { HostApplication } from '../index.ts';

const zeroUsage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};

type ScriptTurn =
  | { kind: 'text'; text: string }
  | { kind: 'toolCall'; id: string; name: string; arguments: Record<string, string> };

const MCP_SERVER_SCRIPT = `
const readline = require('node:readline');
const tag = process.argv[2] || 'default';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'mcp-' + tag, version: '1.0.0' },
        instructions: 'Server tag: ' + tag
      }
    });
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'search',
            description: '检索词条',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
          },
          {
            name: 'mutate',
            description: '更新外部词条',
            inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }
          }
        ]
      }
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const toolName = msg.params.name;
    const args = msg.params.arguments || {};
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: tag + ':' + toolName + ':' + JSON.stringify(args) }]
      }
    });
    return;
  }
  if (msg.method === 'resources/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resources: [{ uri: tag + '://doc-1', name: tag + ' 文档', mimeType: 'text/plain' }]
      }
    });
    return;
  }
  if (msg.method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: [{ uri: msg.params.uri, mimeType: 'text/plain', text: 'resource-from-' + tag }]
      }
    });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
});
`;

describe('HostApplication MCP 接入', () => {
  let root: string;
  let scriptPath: string;
  let app: HostApplication;
  let contexts: Context[];
  let scriptQueue: ScriptTurn[];

  const modelRef = { provider: 'mcp-test', id: 'scripted-model' };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chaptale-host-mcp-'));
    for (const sub of ['agent', 'sessions', 'cwd', 'data']) {
      await mkdir(join(root, sub), { recursive: true });
    }
    scriptPath = join(root, 'mcp-srv.cjs');
    await writeFile(scriptPath, MCP_SERVER_SCRIPT, 'utf8');
    contexts = [];
    scriptQueue = [];

    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false
    });
    runtime.registerProvider(modelRef.provider, {
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'offline-key',
      api: 'mcp-scripted-api',
      models: [
        {
          id: modelRef.id,
          name: 'MCP 测试离线模型',
          reasoning: false,
          input: ['text'],
          contextWindow: 16384,
          maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ],
      streamSimple: (target, context) => {
        contexts.push(structuredClone(context));
        const step = scriptQueue.shift() ?? { kind: 'text', text: '完成' };
        const stream = createAssistantMessageEventStream();
        const content =
          step.kind === 'toolCall'
            ? [{ type: 'toolCall' as const, id: step.id, name: step.name, arguments: step.arguments }]
            : [{ type: 'text' as const, text: step.text }];
        const message = {
          role: 'assistant' as const,
          content,
          api: target.api,
          provider: target.provider,
          model: target.id,
          usage: zeroUsage,
          stopReason: step.kind === 'toolCall' ? ('toolUse' as const) : ('stop' as const),
          timestamp: Date.now()
        };
        queueMicrotask(() => {
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: message.stopReason, message });
        });
        return stream;
      }
    });

    app = await HostApplication.create({
      cwd: join(root, 'cwd'),
      agentDir: join(root, 'agent'),
      sessionDir: join(root, 'sessions'),
      settingsFile: join(root, 'data', 'settings.json'),
      builtinInstructions: [{ name: '主创', role: 'system', text: '你是小说创作助手。', enabled: true }],
      modelRuntime: runtime,
      modelConfiguration: new HostModelConfiguration(join(root, 'data'), runtime),
      embeddingConfiguration: new EmbeddingConfiguration(join(root, 'data')),
      tools: cwd => [defineTool(createReadToolDefinition(cwd))]
    });
  });

  afterEach(async () => {
    await app.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const server = (tag: string, extra: Record<string, unknown> = {}) => ({
    command: process.execPath,
    args: [scriptPath, tag],
    ...extra
  });

  async function saveGlobal(mcpServers: Record<string, unknown>): Promise<void> {
    const saved = (await app.execute({
      method: 'saveMcpConfig',
      input: { scope: 'global', workId: null, json: JSON.stringify({ mcpServers }) }
    })) as ManagedMcpSnapshot;
    expect(saved.globalErrors).toEqual([]);
    await expect
      .poll(async () => {
        const state = (await app.execute({ method: 'getMcpState', input: { workId: null } })) as ManagedMcpSnapshot;
        return state.servers.map(item => item.state);
      })
      .toEqual(Object.keys(mcpServers).map(() => 'connected'));
  }

  /** 这次请求声明给模型的工具。 */
  const declared = (context: Context) => getCurrentTools(context.messages).map(tool => tool.name);
  const view = (id: string) => app.snapshot().sessions.find(item => item.id === id)!;
  const transcript = (id: string) => JSON.stringify(view(id).messages);
  /** 会话里按顺序出现过的脚本内子调用。 */
  const nested = (id: string) => view(id).messages.flatMap(message => message.nestedTools ?? []);

  /** 发送一轮脚本并等到出现一条授权请求。 */
  async function promptUntilApproval(id: string, ...turns: ScriptTurn[]) {
    scriptQueue.push(...turns, { kind: 'text', text: '完成' });
    await app.execute({ method: 'prompt', input: { id, text: '继续' } });
    await expect.poll(() => app.snapshot().approvals.length).toBe(1);
    return app.snapshot().approvals[0]!;
  }

  async function waitIdle(id: string): Promise<void> {
    await expect.poll(() => view(id).running).toBe(false);
    expect(view(id).error).toBeUndefined();
  }

  const codemode = (id: string, code: string): ScriptTurn => ({
    kind: 'toolCall',
    id,
    name: 'codemode',
    arguments: { code }
  });

  it('讨论模式下 MCP 调用逐次授权：记住单个工具、记住整台服务、资源工具按目标服务求值、拒绝后不执行', async () => {
    await saveGlobal({ wiki: server('wiki-v1'), notes: server('notes-v1') });
    const id = (await app.execute({ method: 'create', input: { model: modelRef, workId: null } })) as string;
    await app.execute({ method: 'mode', input: { id, mode: 'discuss' } });

    // 脚本内的嵌套调用同样要作者授权；独立会话不提供作品级记住。
    const search = await promptUntilApproval(
      id,
      codemode('c1', 'return await tools.mcp__wiki__search({ q: "长安" });')
    );
    expect(search).toMatchObject({
      toolName: 'mcp__wiki__search',
      remember: { capability: 'mcp', serverScope: 'global', serverName: 'wiki', toolLabel: 'search', allowWork: false }
    });
    expect(transcript(id)).not.toContain('wiki-v1:search');
    await app.execute({
      method: 'approve',
      input: { id: search.id, allow: true, scope: 'session', mcpTarget: 'tool' }
    });
    await waitIdle(id);
    expect(transcript(id)).toContain('wiki-v1:search');
    // 界面据此显示“哪台服务的哪个工具”，不从工具名拆前缀。
    expect(nested(id).at(-1)).toMatchObject({
      name: 'mcp__wiki__search',
      status: 'ok',
      info: { mcpServer: 'wiki', mcpTool: 'search' }
    });
    expect(app.snapshot().settings.toolPermissions).toMatchObject([
      { scope: { kind: 'session' }, capability: 'mcp', serverName: 'wiki', toolName: 'search' }
    ]);

    // 记住的是 search，同一服务的 mutate 仍要询问；这次记住整台服务。
    const mutate = await promptUntilApproval(
      id,
      codemode(
        'c2',
        'const a = await tools.mcp__wiki__search({ q: "洛阳" }); const b = await tools.mcp__wiki__mutate({ title: "新词条" }); return [a, b];'
      )
    );
    expect(mutate.remember).toMatchObject({ serverName: 'wiki', toolLabel: 'mutate' });
    expect(transcript(id)).not.toContain('wiki-v1:mutate');
    await app.execute({
      method: 'approve',
      input: { id: mutate.id, allow: true, scope: 'session', mcpTarget: 'server' }
    });
    await waitIdle(id);
    expect(transcript(id)).toContain('wiki-v1:mutate');

    // 指定 wiki 的资源读取已被整台授权覆盖；不指定服务的列举还会访问 notes，拒绝后整次调用不执行。
    const listing = await promptUntilApproval(
      id,
      codemode('c3', 'return await tools.read_mcp_resource({ server: "wiki", uri: "wiki-v1://doc-1" });'),
      codemode('c4', 'return await tools.list_mcp_resources({});')
    );
    expect(listing.remember).toMatchObject({ serverName: 'notes', toolLabel: 'list_mcp_resources' });
    expect(transcript(id)).toContain('resource-from-wiki-v1');
    await app.execute({ method: 'approve', input: { id: listing.id, allow: false } });
    await waitIdle(id);
    expect(transcript(id)).not.toContain('notes-v1 文档');
    expect(transcript(id)).not.toContain('wiki-v1 文档');
    // 被拒绝的调用没有结果元数据，仍能认出是哪个资源工具；指定了服务的读取带上服务名。
    expect(nested(id).slice(-2)).toMatchObject([
      { name: 'read_mcp_resource', status: 'ok', info: { mcpServer: 'wiki', mcpTool: 'read_mcp_resource' } },
      { name: 'list_mcp_resources', status: 'error', info: { mcpTool: 'list_mcp_resources' } }
    ]);
  }, 30_000);

  it('保存配置后已打开的会话换用新连接：改为 direct 的工具直接声明给模型，命令变化使旧授权失效', async () => {
    await saveGlobal({ wiki: server('wiki-v1') });
    const id = (await app.execute({ method: 'create', input: { model: modelRef, workId: null } })) as string;
    const first = await promptUntilApproval(id, codemode('c1', 'return await tools.mcp__wiki__search({ q: "长安" });'));
    await app.execute({
      method: 'approve',
      input: { id: first.id, allow: true, scope: 'session', mcpTarget: 'server' }
    });
    await waitIdle(id);
    expect(declared(contexts[0]!)).not.toContain('mcp__wiki__search');

    await saveGlobal({ wiki: server('wiki-v2', { exposure: 'direct' }) });
    await expect.poll(() => app.liveSession(id)!.getActiveToolNames()).toContain('mcp__wiki__search');

    const requests = contexts.length;
    const again = await promptUntilApproval(id, {
      kind: 'toolCall',
      id: 'c2',
      name: 'mcp__wiki__search',
      arguments: { q: '大明宫' }
    });
    expect(declared(contexts[requests]!)).toContain('mcp__wiki__search');
    expect(again.toolName).toBe('mcp__wiki__search');
    await app.execute({ method: 'approve', input: { id: again.id, allow: true } });
    await waitIdle(id);
    expect(transcript(id)).toContain('wiki-v2:search');

    // 停用后工具从会话撤下，模型仍调用时不执行。
    await app.execute({
      method: 'patchMcpServer',
      input: { targetScope: 'global', workId: null, name: 'wiki', enabled: false }
    });
    await expect.poll(() => app.liveSession(id)!.getActiveToolNames()).not.toContain('mcp__wiki__search');
    scriptQueue.push(
      { kind: 'toolCall', id: 'c3', name: 'mcp__wiki__search', arguments: { q: '停用后' } },
      { kind: 'text', text: '完成' }
    );
    await app.execute({ method: 'prompt', input: { id, text: '继续' } });
    await waitIdle(id);
    expect(app.snapshot().approvals).toEqual([]);
    expect(view(id).messages.find(message => message.toolCallId === 'c3')).toMatchObject({ error: true });
    expect(transcript(id)).not.toContain('wiki-v2:search:{\\"q\\":\\"停用后');
    // 服务停用后，之前的调用仍按 pi 保存的结果元数据显示服务与工具。
    expect(view(id).messages.find(message => message.toolCallId === 'c2')).toMatchObject({
      toolInfo: { mcpServer: 'wiki', mcpTool: 'search' }
    });
  }, 30_000);

  it('修改指令使会话重载后，MCP 工具仍能调用', async () => {
    await saveGlobal({ wiki: server('wiki-v1') });
    const id = (await app.execute({ method: 'create', input: { model: modelRef, workId: null } })) as string;
    const first = await promptUntilApproval(id, codemode('c1', 'return await tools.mcp__wiki__search({ q: "长安" });'));
    await app.execute({
      method: 'approve',
      input: { id: first.id, allow: true, scope: 'session', mcpTarget: 'server' }
    });
    await waitIdle(id);

    await app.execute({
      method: 'instructions',
      input: { id, entries: [{ name: '主创', role: 'system', text: '你是剧本创作助手。', enabled: true }] }
    });
    scriptQueue.push(codemode('c2', 'return await tools.mcp__wiki__search({ q: "重载后" });'), {
      kind: 'text',
      text: '完成'
    });
    await app.execute({ method: 'prompt', input: { id, text: '继续' } });
    await waitIdle(id);
    expect(app.liveSession(id)!.systemPrompt).toContain('你是剧本创作助手。');
    // 服务器的输出回到了这次调用的结果里，说明重载后连接还在。
    const result = view(id).messages.find(message => message.toolCallId === 'c2')!;
    expect(result.error).toBe(false);
    expect(result.text).toContain('wiki-v1:search');
    expect(nested(id).at(-1)).toMatchObject({ id: 'c2/1', name: 'mcp__wiki__search', status: 'ok' });
  }, 30_000);

  it('saveMcpServer 返回结构化配置且不把服务器 instructions 混入表单 description；deleteMcpServer 同步清理 OAuth 凭据', async () => {
    const created = (await app.execute({
      method: 'saveMcpServer',
      input: {
        scope: 'global',
        workId: null,
        name: 'wiki',
        mode: 'create',
        config: {
          transport: 'stdio',
          command: process.execPath,
          args: [scriptPath, 'wiki-v1'],
          enabled: true,
          exposure: 'codemode'
        }
      }
    })) as ManagedMcpSnapshot;
    expect(created.servers).toHaveLength(1);
    await expect
      .poll(async () => {
        const snap = (await app.execute({ method: 'getMcpState', input: { workId: null } })) as ManagedMcpSnapshot;
        return snap.servers[0];
      })
      .toMatchObject({
        state: 'connected',
        description: 'Server tag: wiki-v1'
      });

    const connected = (await app.execute({ method: 'getMcpState', input: { workId: null } })) as ManagedMcpSnapshot;
    // 展示用 description 回退到服务器 instructions，但表单回填 config.description 保持为空
    expect(connected.servers[0]!.config).toEqual({
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath, 'wiki-v1'],
      enabled: true,
      exposure: 'codemode'
    });

    // 为一台全局远程服务写入本机 OAuth 凭据后删除它，确认凭据文件同步清理
    await app.execute({
      method: 'saveMcpServer',
      input: {
        scope: 'global',
        workId: null,
        name: 'remote',
        mode: 'create',
        config: {
          transport: 'http',
          url: 'https://mcp.example.com/mcp',
          enabled: false,
          exposure: 'codemode'
        }
      }
    });
    const authFile = join(root, 'agent', 'mcp-auth.json');
    await writeFile(
      authFile,
      JSON.stringify({
        version: 1,
        entries: {
          'global:remote': {
            serverUrl: 'https://mcp.example.com/mcp',
            tokens: { access_token: 'secret-token', token_type: 'Bearer' }
          }
        }
      }),
      'utf8'
    );
    const beforeDelete = (await app.execute({ method: 'getMcpState', input: { workId: null } })) as ManagedMcpSnapshot;
    expect(beforeDelete.servers.find(item => item.name === 'remote')?.hasStoredAuth).toBe(true);

    const afterDelete = (await app.execute({
      method: 'deleteMcpServer',
      input: { scope: 'global', workId: null, name: 'remote' }
    })) as ManagedMcpSnapshot;
    expect(afterDelete.servers.some(item => item.name === 'remote')).toBe(false);
    const storedAuth = JSON.parse(await readFile(authFile, 'utf8')) as { entries: Record<string, unknown> };
    expect(storedAuth.entries['global:remote']).toBeUndefined();
  }, 30_000);
});

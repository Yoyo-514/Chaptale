import { describe, expect, it } from 'vitest';

import {
  buildMcpFormConfig,
  createArgRow,
  createEmptyMcpDraft,
  createKvRow,
  draftFromMcpConfig,
  hasConnectionIdentityChanged,
  splitCommandLine
} from '../settings/mcp/model/form-draft';
import { mergeImportedMcpJson, parseMcpImportJson } from '../settings/mcp/model/json-import';

describe('MCP 表单工具函数', () => {
  it('splitCommandLine 拆分整条命令行，同时保留 Windows 反斜杠路径与带空格引号参数', () => {
    expect(splitCommandLine('npx -y @modelcontextprotocol/server-filesystem "D:\\My Novels\\山海卷"')).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\My Novels\\山海卷']
    });

    expect(splitCommandLine('"C:\\Program Files\\nodejs\\node.exe" D:\\tools\\srv.cjs --mode \'dev test\'')).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['D:\\tools\\srv.cjs', '--mode', 'dev test']
    });

    // 单个无引号的 Windows 可执行文件路径含空格时不误拆
    expect(splitCommandLine('C:\\Program Files\\nodejs\\node.exe')).toBeNull();
    // 单个词、多行文本、未闭合引号不拆
    expect(splitCommandLine('npx')).toBeNull();
    expect(splitCommandLine('npx -y "unclosed')).toBeNull();
    expect(splitCommandLine('npx -y\nfoo')).toBeNull();
  });

  it('buildMcpFormConfig 校验名称、URL、重复键与空键，并输出干净的结构化配置', () => {
    const invalidName = buildMcpFormConfig(createEmptyMcpDraft({ name: 'bad name', command: 'node' }));
    expect(invalidName.ok).toBe(false);

    const dupHeader = buildMcpFormConfig(
      createEmptyMcpDraft({
        name: 'docs',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: [createKvRow('Authorization', 'Bearer a'), createKvRow('authorization', 'Bearer b')]
      })
    );
    expect(dupHeader).toEqual({ ok: false, error: '请求头“authorization”重复，请合并后再保存。' });

    const missingKey = buildMcpFormConfig(
      createEmptyMcpDraft({
        name: 'local',
        transport: 'stdio',
        command: 'node',
        env: [createKvRow('', 'secret')]
      })
    );
    expect(missingKey).toEqual({ ok: false, error: '请填写第 1 项环境变量的名称。' });

    const validStdio = buildMcpFormConfig(
      createEmptyMcpDraft({
        name: 'wiki',
        transport: 'stdio',
        command: ' node ',
        args: [createArgRow('server.cjs'), createArgRow('')],
        env: [createKvRow('API_KEY', 'sk-123'), createKvRow('', '')],
        cwd: ' D:\\Novels ',
        description: ' 设定库 ',
        timeout: 90,
        exposure: 'direct',
        enabled: true
      })
    );
    expect(validStdio).toEqual({
      ok: true,
      name: 'wiki',
      config: {
        transport: 'stdio',
        command: 'node',
        args: ['server.cjs'],
        env: { API_KEY: 'sk-123' },
        cwd: 'D:\\Novels',
        description: '设定库',
        timeout: 90,
        exposure: 'direct',
        enabled: true
      }
    });
  });

  it('hasConnectionIdentityChanged 仅在连接身份字段变化时返回 true', () => {
    const initial = {
      transport: 'stdio' as const,
      command: 'node',
      args: ['a.cjs'],
      enabled: true,
      exposure: 'codemode' as const
    };
    const draft = draftFromMcpConfig('wiki', initial);
    draft.description = '改说明不改变指纹';
    draft.exposure = 'direct';
    draft.env.push(createKvRow('DEBUG', '1'));
    expect(hasConnectionIdentityChanged(initial, draft)).toBe(false);

    draft.args.push(createArgRow('--port=3000'));
    expect(hasConnectionIdentityChanged(initial, draft)).toBe(true);
  });

  it('parseMcpImportJson 支持 mcpServers、具名映射与匿名单台三种 JSON 片段，并可无损合并到现有文件', () => {
    const full = parseMcpImportJson(
      JSON.stringify({
        mcpServers: {
          fetch: { command: 'uvx', args: ['mcp-server-fetch'], protocol: '2026-07-28' },
          docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer 1' } }
        }
      })
    );
    expect(full.ok && full.kind === 'named' && full.servers.map(item => item.name)).toEqual(['fetch', 'docs']);

    const mapped = parseMcpImportJson(JSON.stringify({ wiki: { command: 'node', args: ['w.cjs'] } }));
    expect(mapped.ok && mapped.kind === 'named' && mapped.servers[0]?.name).toBe('wiki');

    const unnamed = parseMcpImportJson(JSON.stringify({ url: 'https://mcp.example.com/mcp' }));
    expect(unnamed.ok && unnamed.kind === 'single-unnamed' && unnamed.server.transport).toBe('http');

    if (!full.ok || full.kind !== 'named') throw new Error('expected named import');
    const merged = mergeImportedMcpJson(
      '{\n    "mcpServers": {\n        "keep": {\n            "url": "https://keep.example.com/mcp"\n        }\n    }\n}\n',
      full.servers
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error(merged.error);
    expect(merged.json).toContain('    "mcpServers"');
    const parsedMerged = JSON.parse(merged.json);
    expect(Object.keys(parsedMerged.mcpServers)).toEqual(['keep', 'fetch', 'docs']);
    expect(parsedMerged.mcpServers.fetch.protocol).toBe('2026-07-28');
  });
});

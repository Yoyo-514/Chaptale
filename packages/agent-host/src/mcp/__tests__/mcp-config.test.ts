import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  deleteMcpServerInFile,
  patchMcpServerInFile,
  resetMcpWorkOverrideInFile,
  saveMcpServerInFile,
  saveValidatedMcpConfig
} from '../config-store.ts';
import { computeMcpServerFingerprint, globalMcpConfigFile, loadMergedMcpConfig, workMcpConfigFile } from '../config.ts';

describe('MCP 两级配置与字面量校验', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'chaptale-mcp-cfg-'));
    dirs.push(dir);
    return dir;
  }

  it('保存时拦截 ! 命令注入与 ${VAR} 占位符，同时完整保留含普通 $ 的密钥字面量', async () => {
    const root = await makeTempDir();
    const file = globalMcpConfigFile(root);

    await expect(
      saveValidatedMcpConfig(
        file,
        'global',
        JSON.stringify({
          mcpServers: {
            badCmd: { url: 'https://example.com/mcp', headers: { Authorization: '!gh auth token' } }
          }
        })
      )
    ).rejects.toThrow(/命令/);

    await expect(
      saveValidatedMcpConfig(
        file,
        'global',
        JSON.stringify({
          mcpServers: {
            badEnv: { command: 'node', args: ['srv.js'], env: { API_KEY: '${TAVILY_API_KEY}' } }
          }
        })
      )
    ).rejects.toThrow(/环境变量/);

    await saveValidatedMcpConfig(
      file,
      'global',
      JSON.stringify(
        {
          mcpServers: {
            wiki: {
              url: 'https://wiki.example.com/mcp',
              headers: { Authorization: 'Bearer $2b$12$literalSecretToken!' }
            }
          }
        },
        null,
        2
      )
    );

    const loaded = await loadMergedMcpConfig({ agentDir: root, workId: null, workFilesDir: null });
    expect(loaded.globalErrors).toEqual([]);
    expect(loaded.servers).toHaveLength(1);
    const server = loaded.servers[0]!;
    expect('url' in server.config && server.config.headers?.Authorization).toBe('Bearer $2b$12$literalSecretToken!');
  });

  it('合并全局与作品级 mcp.json：支持作品专属服务、同名替换及对全局服务的轻量启停/暴露覆盖', async () => {
    const root = await makeTempDir();
    const agentDir = join(root, 'agent');
    const workFilesDir = join(root, 'works', 'w1', 'files');
    const globalFile = globalMcpConfigFile(agentDir);
    const workFile = workMcpConfigFile(workFilesDir);

    await saveValidatedMcpConfig(
      globalFile,
      'global',
      JSON.stringify({
        mcpServers: {
          exa: { url: 'https://exa.example.com/mcp', description: '全网检索' },
          notion: { url: 'https://notion.example.com/mcp', exposure: 'direct' },
          shared: { command: 'node', args: ['global.js'] }
        }
      })
    );

    await saveValidatedMcpConfig(
      workFile,
      'work',
      JSON.stringify(
        {
          mcpServers: {
            notion: { enabled: false },
            exa: { exposure: 'deferred' },
            shared: { command: 'node', args: ['work-specific.js'] },
            tang: { command: 'node', args: ['tang-db.js'], description: '唐代官制库' }
          }
        },
        null,
        4
      )
    );

    const merged = await loadMergedMcpConfig({ agentDir, workId: 'w1', workFilesDir });
    expect(merged.globalErrors).toEqual([]);
    expect(merged.workErrors).toEqual([]);

    const byName = new Map(merged.servers.map(item => [item.name, item]));
    // 轻量覆盖保留全局底层连接归属，但应用当前作品的 enabled / exposure
    expect(byName.get('notion')).toMatchObject({
      definedIn: 'global',
      definedWorkId: null,
      overriddenInWork: true,
      enabled: false,
      exposure: 'direct'
    });
    expect(byName.get('exa')).toMatchObject({
      definedIn: 'global',
      definedWorkId: null,
      overriddenInWork: true,
      enabled: true,
      exposure: 'deferred'
    });
    // 同名完整定义替换为作品级连接
    expect(byName.get('shared')).toMatchObject({
      definedIn: 'work',
      definedWorkId: 'w1',
      overriddenInWork: false
    });
    expect(byName.get('shared')!.config).toMatchObject({ args: ['work-specific.js'] });
    // 作品新增专属服务
    expect(byName.get('tang')).toMatchObject({
      definedIn: 'work',
      definedWorkId: 'w1',
      enabled: true,
      exposure: 'codemode'
    });

    // patchMcpServerInFile 保留文件原有 4 空格缩进，且指纹在只改 exposure 时稳定、改命令或 URL 时变化
    await patchMcpServerInFile(workFile, 'work', 'tang', { exposure: 'direct' });
    const afterPatch = await loadMergedMcpConfig({ agentDir, workId: 'w1', workFilesDir });
    expect(afterPatch.workJson).toContain('    "mcpServers"');
    const tangBefore = byName.get('tang')!;
    const tangAfter = afterPatch.servers.find(item => item.name === 'tang')!;
    expect(tangAfter.exposure).toBe('direct');
    expect(tangAfter.fingerprint).toBe(tangBefore.fingerprint);

    const changedCmdFp = computeMcpServerFingerprint('work', 'w1', 'tang', {
      command: 'node',
      args: ['other-script.js']
    });
    expect(changedCmdFp).not.toBe(tangBefore.fingerprint);

    // 磁盘文件被外部手工改坏时，loadMergedMcpConfig 不抛异常崩掉宿主，而是收集到 errors 供界面提示
    await writeFile(workFile, '{ broken json', 'utf8');
    const broken = await loadMergedMcpConfig({ agentDir, workId: 'w1', workFilesDir });
    expect(broken.workErrors.length).toBeGreaterThan(0);
    expect(broken.servers.map(item => item.name)).toEqual(['exa', 'notion', 'shared']);
  });

  it('S10: 同一 mcp.json 内并发修改不同服务时按文件串行，不会互相覆盖', async () => {
    const agentDir = await makeTempDir();
    const globalFile = globalMcpConfigFile(agentDir);
    await saveValidatedMcpConfig(
      globalFile,
      'global',
      JSON.stringify(
        {
          mcpServers: {
            alpha: { url: 'https://alpha.example.com/mcp' },
            beta: { url: 'https://beta.example.com/mcp' },
            gamma: { url: 'https://gamma.example.com/mcp' }
          }
        },
        null,
        2
      )
    );

    await Promise.all([
      patchMcpServerInFile(globalFile, 'global', 'alpha', { enabled: false }),
      patchMcpServerInFile(globalFile, 'global', 'beta', { exposure: 'direct' }),
      patchMcpServerInFile(globalFile, 'global', 'gamma', { enabled: false, exposure: 'deferred' })
    ]);

    const merged = await loadMergedMcpConfig({ agentDir, workId: null, workFilesDir: null });
    const byName = new Map(merged.servers.map(server => [server.name, server]));
    expect(byName.get('alpha')).toMatchObject({ enabled: false, exposure: 'codemode' });
    expect(byName.get('beta')).toMatchObject({ enabled: true, exposure: 'direct' });
    expect(byName.get('gamma')).toMatchObject({ enabled: false, exposure: 'deferred' });
  });

  it('结构化保存、编辑保真冷门字段、删除与重置作品轻量覆盖', async () => {
    const root = await makeTempDir();
    const agentDir = join(root, 'agent');
    const workFilesDir = join(root, 'works', 'w1', 'files');
    const globalFile = globalMcpConfigFile(agentDir);
    const workFile = workMcpConfigFile(workFilesDir);

    // 预置带冷门字段（protocol、toolExposure、oauth.callbackPort、hidden）和 4 空格缩进的远程服务
    await saveValidatedMcpConfig(
      globalFile,
      'global',
      JSON.stringify(
        {
          mcpServers: {
            my_wiki: {
              url: 'https://wiki.example.com/mcp',
              headers: { 'X-Team': 'story' },
              oauth: {
                clientId: 'cid-old',
                callbackPort: 45123,
                authServerMetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server'
              },
              protocol: '2026-07-28',
              exposure: 'hidden',
              toolExposure: { dangerous: 'hidden' }
            }
          }
        },
        null,
        4
      )
    );

    // 新建不允许覆盖当前层已有同名服务
    await expect(
      saveMcpServerInFile(globalFile, 'global', {
        name: 'my_wiki',
        mode: 'create',
        config: { transport: 'http', url: 'https://other.example.com/mcp', enabled: true, exposure: 'codemode' }
      })
    ).rejects.toThrow(/已存在/);

    // 作品层新建与全局不同名但规范化命名空间冲突的服务应被拦截
    await expect(
      saveMcpServerInFile(workFile, 'work', {
        name: 'my-wiki',
        mode: 'create',
        config: { transport: 'stdio', command: 'node', args: ['a.js'], enabled: true, exposure: 'codemode' },
        globalServerNames: ['my_wiki']
      })
    ).rejects.toThrow(/工具前缀冲突/);

    // 编辑已有 HTTP 服务：更新 url / oauth.clientId / timeout，保留未受表单管理的冷门字段与 4 空格缩进
    await saveMcpServerInFile(globalFile, 'global', {
      name: 'my_wiki',
      mode: 'edit',
      config: {
        transport: 'http',
        url: 'https://wiki-v2.example.com/mcp',
        headers: { 'X-Team': 'story-v2' },
        oauth: { clientId: 'cid-new', scope: 'read' },
        description: '百科服务',
        enabled: true,
        exposure: 'hidden',
        timeout: 90
      }
    });

    const afterEdit = await loadMergedMcpConfig({ agentDir, workId: null, workFilesDir: null });
    expect(afterEdit.globalJson).toContain('    "mcpServers"');
    const rawEdited = JSON.parse(afterEdit.globalJson).mcpServers.my_wiki;
    expect(rawEdited).toMatchObject({
      url: 'https://wiki-v2.example.com/mcp',
      headers: { 'X-Team': 'story-v2' },
      oauth: {
        clientId: 'cid-new',
        scope: 'read',
        callbackPort: 45123,
        authServerMetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server'
      },
      protocol: '2026-07-28',
      exposure: 'hidden',
      toolExposure: { dangerous: 'hidden' },
      description: '百科服务',
      timeout: 90
    });

    // 切换传输方式 http -> stdio：清掉 url/headers/oauth，保留 toolExposure 与 protocol
    await saveMcpServerInFile(globalFile, 'global', {
      name: 'my_wiki',
      mode: 'edit',
      config: {
        transport: 'stdio',
        command: 'node',
        args: ['local.cjs'],
        env: { MODE: 'prod' },
        cwd: 'tools',
        enabled: true,
        exposure: 'direct'
      }
    });
    const afterSwitch = JSON.parse(
      (await loadMergedMcpConfig({ agentDir, workId: null, workFilesDir: null })).globalJson
    ).mcpServers.my_wiki;
    expect(afterSwitch.url).toBeUndefined();
    expect(afterSwitch.headers).toBeUndefined();
    expect(afterSwitch.oauth).toBeUndefined();
    expect(afterSwitch).toMatchObject({
      command: 'node',
      args: ['local.cjs'],
      env: { MODE: 'prod' },
      cwd: 'tools',
      exposure: 'direct',
      protocol: '2026-07-28',
      toolExposure: { dangerous: 'hidden' }
    });

    // 作品层轻量覆盖：deleteMcpServerInFile 拒绝删除轻量覆盖，resetMcpWorkOverrideInFile 可正常还原
    await patchMcpServerInFile(workFile, 'work', 'my_wiki', { enabled: false });
    await expect(deleteMcpServerInFile(workFile, 'work', 'my_wiki')).rejects.toThrow(/全局/);
    await resetMcpWorkOverrideInFile(workFile, 'my_wiki');
    const afterReset = await loadMergedMcpConfig({ agentDir, workId: 'w1', workFilesDir });
    expect(afterReset.servers.find(item => item.name === 'my_wiki')).toMatchObject({
      definedIn: 'global',
      overriddenInWork: false,
      enabled: true
    });

    // 作品层完整独立定义：resetMcpWorkOverrideInFile 拒绝误删，deleteMcpServerInFile 正常删除
    await saveMcpServerInFile(workFile, 'work', {
      name: 'local_only',
      mode: 'create',
      config: { transport: 'stdio', command: 'node', args: ['only.cjs'], enabled: true, exposure: 'codemode' }
    });
    await expect(resetMcpWorkOverrideInFile(workFile, 'local_only')).rejects.toThrow(/独立定义/);
    await deleteMcpServerInFile(workFile, 'work', 'local_only');
    const afterDelete = await loadMergedMcpConfig({ agentDir, workId: 'w1', workFilesDir });
    expect(afterDelete.servers.some(item => item.name === 'local_only')).toBe(false);
  });
});

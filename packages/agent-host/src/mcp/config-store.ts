import { isMcpServerOverride, mcpNamespace } from '@earendil-works/pi-mcp';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type {
  McpConfigScope,
  McpOAuthFormConfig,
  McpSelectableExposure,
  McpServerFormConfig
} from '../protocol/index.ts';
import {
  EMPTY_MCP_JSON,
  isPlainRecord,
  MCP_SERVER_NAME_RE,
  parseMcpConfigText,
  readMcpJsonOrEmpty,
  type ResolvedMcpServerEntry
} from './config.ts';

const mcpFileQueues = new Map<string, Promise<void>>();

function mcpQueueKey(filePath: string): string {
  const full = resolve(filePath);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/** 按 mcp.json 文件路径串行执行读写替换，避免同一配置内并发修改互相覆盖。 */
function serializeMcpConfigWrite<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const key = mcpQueueKey(filePath);
  const previous = mcpFileQueues.get(key) ?? Promise.resolve();
  const operation = previous.then(task, task);
  const settled = operation.then(
    () => undefined,
    () => undefined
  );
  mcpFileQueues.set(key, settled);
  void settled.finally(() => {
    if (mcpFileQueues.get(key) === settled) mcpFileQueues.delete(key);
  });
  return operation;
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function saveValidatedMcpConfigUnlocked(
  filePath: string,
  scope: McpConfigScope,
  jsonText: string
): Promise<void> {
  const trimmed = jsonText.trim();
  const normalized = trimmed.length === 0 ? EMPTY_MCP_JSON : `${trimmed}\n`;
  const parsed = parseMcpConfigText(normalized, scope);
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.join('\n'));
  }
  await writeFileAtomic(filePath, normalized);
}

export function saveValidatedMcpConfig(filePath: string, scope: McpConfigScope, jsonText: string): Promise<void> {
  return serializeMcpConfigWrite(filePath, () => saveValidatedMcpConfigUnlocked(filePath, scope, jsonText));
}

function detectIndent(text: string): string | number {
  const match = text.match(/\n([ \t]+)"/);
  return match ? match[1]! : 2;
}

function mutateMcpJsonFile(
  filePath: string,
  scope: McpConfigScope,
  mutator: (servers: Record<string, unknown>) => boolean | void
): Promise<void> {
  return serializeMcpConfigWrite(filePath, async () => {
    const current = await readMcpJsonOrEmpty(filePath);
    const indent = detectIndent(current.text);
    let root: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(current.text);
      if (!isPlainRecord(parsed)) throw new Error('当前 mcp.json 顶层不是对象，请先修复配置文件。');
      root = { ...parsed };
    } catch (cause) {
      throw new Error(
        `当前 mcp.json 存在语法错误，请先修复后再操作：${cause instanceof Error ? cause.message : String(cause)}`,
        { cause }
      );
    }

    const servers = isPlainRecord(root.mcpServers) ? { ...root.mcpServers } : {};
    if (mutator(servers) === false) return;

    root.mcpServers = servers;
    const serialized = `${JSON.stringify(root, null, indent)}\n`;
    await saveValidatedMcpConfigUnlocked(filePath, scope, serialized);
  });
}

export function patchMcpServerInFile(
  filePath: string,
  scope: McpConfigScope,
  name: string,
  patch: { enabled?: boolean; exposure?: McpSelectableExposure }
): Promise<void> {
  return mutateMcpJsonFile(filePath, scope, servers => {
    const existing = servers[name];

    if (existing === undefined) {
      if (scope !== 'work') {
        throw new Error(`未在配置文件中找到 MCP 服务 "${name}"。`);
      }
      const nextOverride: Record<string, unknown> = {};
      if (patch.enabled !== undefined) nextOverride.enabled = patch.enabled;
      if (patch.exposure !== undefined) nextOverride.exposure = patch.exposure;
      servers[name] = nextOverride;
    } else if (isPlainRecord(existing)) {
      const nextEntry: Record<string, unknown> = { ...existing };
      if (patch.enabled !== undefined) nextEntry.enabled = patch.enabled;
      if (patch.exposure !== undefined) nextEntry.exposure = patch.exposure;
      servers[name] = nextEntry;
    } else {
      throw new Error(`MCP 服务 "${name}" 的配置项不是对象。`);
    }
  });
}

function mergeOAuthFormConfig(
  existing: unknown,
  oauth: McpOAuthFormConfig | undefined
): Record<string, unknown> | undefined {
  const next = isPlainRecord(existing) ? { ...existing } : {};
  const setOrDelete = (key: keyof McpOAuthFormConfig, raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (trimmed) next[key] = trimmed;
    else delete next[key];
  };
  setOrDelete('clientId', oauth?.clientId);
  setOrDelete('clientSecret', oauth?.clientSecret);
  setOrDelete('scope', oauth?.scope);
  return Object.keys(next).length > 0 ? next : undefined;
}

function applyFormConfigToEntry(
  existing: Record<string, unknown> | undefined,
  form: McpServerFormConfig
): Record<string, unknown> {
  const next: Record<string, unknown> = existing ? { ...existing } : {};
  const wasStdio = existing !== undefined && 'command' in existing;
  const wasHttp = existing !== undefined && 'url' in existing;

  if (form.transport === 'stdio') {
    delete next.url;
    delete next.headers;
    delete next.oauth;
    if (wasHttp) delete next.type;

    next.command = form.command.trim();
    if (form.args && form.args.length > 0) next.args = [...form.args];
    else delete next.args;

    if (form.env && Object.keys(form.env).length > 0) next.env = { ...form.env };
    else delete next.env;

    const cwd = form.cwd?.trim();
    if (cwd) next.cwd = cwd;
    else delete next.cwd;
  } else {
    delete next.command;
    delete next.args;
    delete next.env;
    delete next.cwd;
    if (wasStdio) delete next.type;

    next.url = form.url.trim();
    if (form.headers && Object.keys(form.headers).length > 0) next.headers = { ...form.headers };
    else delete next.headers;

    const mergedOAuth = mergeOAuthFormConfig(next.oauth, form.oauth);
    if (mergedOAuth) next.oauth = mergedOAuth;
    else delete next.oauth;
  }

  const description = form.description?.trim();
  if (description) next.description = description;
  else delete next.description;

  if (form.enabled === false) next.enabled = false;
  else delete next.enabled;

  if (form.exposure !== 'codemode') next.exposure = form.exposure;
  else delete next.exposure;

  if (form.timeout !== undefined) next.timeout = form.timeout;
  else delete next.timeout;

  return next;
}

export function toMcpServerFormConfig(entry: ResolvedMcpServerEntry): McpServerFormConfig {
  const { config, enabled, exposure } = entry;
  const base = {
    enabled,
    exposure,
    ...(config.description ? { description: config.description } : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {})
  };
  if ('command' in config) {
    return {
      ...base,
      transport: 'stdio',
      command: config.command,
      ...(config.args?.length ? { args: [...config.args] } : {}),
      ...(config.env && Object.keys(config.env).length > 0 ? { env: { ...config.env } } : {}),
      ...(config.cwd ? { cwd: config.cwd } : {})
    };
  }
  const oauth: McpOAuthFormConfig = {
    ...(config.oauth?.clientId ? { clientId: config.oauth.clientId } : {}),
    ...(config.oauth?.clientSecret ? { clientSecret: config.oauth.clientSecret } : {}),
    ...(config.oauth?.scope ? { scope: config.oauth.scope } : {})
  };
  return {
    ...base,
    transport: 'http',
    url: config.url,
    ...(config.headers && Object.keys(config.headers).length > 0 ? { headers: { ...config.headers } } : {}),
    ...(Object.keys(oauth).length > 0 ? { oauth } : {})
  };
}

export function saveMcpServerInFile(
  filePath: string,
  scope: McpConfigScope,
  options: {
    name: string;
    mode: 'create' | 'edit';
    config: McpServerFormConfig;
    globalServerNames?: Iterable<string>;
  }
): Promise<void> {
  const name = options.name.trim();
  if (!name) {
    return Promise.reject(new Error('请填写 MCP 服务名称。'));
  }
  if (!MCP_SERVER_NAME_RE.test(name)) {
    return Promise.reject(new Error(`MCP 服务名称 "${name}" 仅支持字母、数字、下划线与连字符。`));
  }
  if (scope === 'work' && options.globalServerNames) {
    const ns = mcpNamespace(name);
    for (const globalName of options.globalServerNames) {
      if (globalName !== name && mcpNamespace(globalName) === ns) {
        return Promise.reject(
          new Error(`作品级 MCP 服务 "${name}" 与全局服务 "${globalName}" 的工具前缀冲突（均为 ${ns}）。`)
        );
      }
    }
  }

  return mutateMcpJsonFile(filePath, scope, servers => {
    const existing = servers[name];
    const existingIsOverride = scope === 'work' && isPlainRecord(existing) && isMcpServerOverride(existing);

    if (options.mode === 'create') {
      if (existing !== undefined && !existingIsOverride) {
        throw new Error(`当前配置中已存在名为 "${name}" 的 MCP 服务。`);
      }
      servers[name] = applyFormConfigToEntry(undefined, options.config);
      return;
    }

    if (!isPlainRecord(existing) || existingIsOverride) {
      throw new Error(`未在当前配置中找到可编辑的 MCP 服务 "${name}"。`);
    }
    servers[name] = applyFormConfigToEntry(existing, options.config);
  });
}

export function deleteMcpServerInFile(filePath: string, scope: McpConfigScope, name: string): Promise<void> {
  return mutateMcpJsonFile(filePath, scope, servers => {
    const existing = servers[name];
    if (existing === undefined) {
      throw new Error(`未在配置文件中找到 MCP 服务 "${name}"。`);
    }
    if (scope === 'work' && isPlainRecord(existing) && isMcpServerOverride(existing)) {
      throw new Error(`MCP 服务 "${name}" 定义在全局配置中，请前往全局删除或只恢复跟随全局。`);
    }
    delete servers[name];
  });
}

export function resetMcpWorkOverrideInFile(filePath: string, name: string): Promise<void> {
  return mutateMcpJsonFile(filePath, 'work', servers => {
    const existing = servers[name];
    if (existing === undefined) return false;
    if (!isPlainRecord(existing) || !isMcpServerOverride(existing)) {
      throw new Error(`MCP 服务 "${name}" 是当前作品的独立定义，不是全局覆盖项。`);
    }
    delete servers[name];
  });
}

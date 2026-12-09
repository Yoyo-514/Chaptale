import type { McpExposureView, McpOAuthFormConfig, McpServerFormConfig } from '@chaptale/agent-host/protocol';

import { isPlainRecord, MCP_SERVER_NAME_RE } from './constants';

export interface ParsedImportServer {
  name: string;
  transport: 'stdio' | 'http';
  endpoint: string;
  raw: Record<string, unknown>;
  formConfig: McpServerFormConfig;
}

export type ParseMcpImportResult =
  | { ok: false; error: string }
  | { ok: true; kind: 'named'; servers: ParsedImportServer[] }
  | { ok: true; kind: 'single-unnamed'; server: Omit<ParsedImportServer, 'name'> };

function toStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseSingleServerObject(raw: Record<string, unknown>): Omit<ParsedImportServer, 'name'> | null {
  const hasCommand = typeof raw.command === 'string' && raw.command.trim().length > 0;
  const hasUrl = typeof raw.url === 'string' && raw.url.trim().length > 0;
  if (hasCommand === hasUrl) return null;

  const exposureRaw = raw.exposure;
  const exposure: McpExposureView =
    exposureRaw === 'codemode' || exposureRaw === 'deferred' || exposureRaw === 'direct' || exposureRaw === 'hidden'
      ? exposureRaw
      : 'codemode';
  const base = {
    enabled: raw.enabled !== false,
    exposure,
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    ...(typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) ? { timeout: raw.timeout } : {})
  };

  if (hasCommand) {
    const command = (raw.command as string).trim();
    const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === 'string') : [];
    const env = toStringRecord(raw.env);
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : undefined;
    return {
      transport: 'stdio',
      endpoint: [command, ...args].join(' '),
      raw: { ...raw },
      formConfig: {
        ...base,
        transport: 'stdio',
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(env ? { env } : {}),
        ...(cwd ? { cwd } : {})
      }
    };
  }

  const url = (raw.url as string).trim();
  const headers = toStringRecord(raw.headers);
  const rawOAuth = isPlainRecord(raw.oauth) ? raw.oauth : undefined;
  const oauth: McpOAuthFormConfig | undefined = rawOAuth
    ? {
        ...(typeof rawOAuth.clientId === 'string' && rawOAuth.clientId.trim()
          ? { clientId: rawOAuth.clientId.trim() }
          : {}),
        ...(typeof rawOAuth.clientSecret === 'string' && rawOAuth.clientSecret.trim()
          ? { clientSecret: rawOAuth.clientSecret.trim() }
          : {}),
        ...(typeof rawOAuth.scope === 'string' && rawOAuth.scope.trim() ? { scope: rawOAuth.scope.trim() } : {})
      }
    : undefined;

  return {
    transport: 'http',
    endpoint: url,
    raw: { ...raw },
    formConfig: {
      ...base,
      transport: 'http',
      url,
      ...(headers ? { headers } : {}),
      ...(oauth && Object.keys(oauth).length > 0 ? { oauth } : {})
    }
  };
}

function parseNamedMap(map: Record<string, unknown>): ParseMcpImportResult {
  const entries = Object.entries(map);
  if (entries.length === 0) {
    return { ok: false, error: '没有找到可导入的服务定义。' };
  }

  const servers: ParsedImportServer[] = [];
  for (const [name, value] of entries) {
    if (!MCP_SERVER_NAME_RE.test(name)) {
      return { ok: false, error: `服务名称“${name}”仅支持字母、数字、下划线与连字符。` };
    }
    if (!isPlainRecord(value)) {
      return { ok: false, error: `服务“${name}”的配置必须是 JSON 对象。` };
    }
    const parsed = parseSingleServerObject(value);
    if (!parsed) {
      return { ok: false, error: `服务“${name}”必须包含有效的 "command" 或 "url"（且不能同时包含两者）。` };
    }
    servers.push({ name, ...parsed });
  }
  return { ok: true, kind: 'named', servers };
}

/** 识别粘贴的 MCP JSON：支持 {"mcpServers":{...}}、{"名称":{...}} 或单个服务对象。 */
export function parseMcpImportJson(raw: string): ParseMcpImportResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请先粘贴 MCP 配置 JSON。' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (cause) {
    return { ok: false, error: `JSON 语法错误：${cause instanceof Error ? cause.message : String(cause)}` };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: '粘贴的内容必须是 JSON 对象。' };
  }

  if ('mcpServers' in parsed) {
    if (!isPlainRecord(parsed.mcpServers)) {
      return { ok: false, error: '"mcpServers" 必须是服务名称到配置对象的映射。' };
    }
    return parseNamedMap(parsed.mcpServers);
  }

  if ('command' in parsed || 'url' in parsed) {
    const single = parseSingleServerObject(parsed);
    if (!single) {
      return { ok: false, error: '服务配置必须且只能包含有效的 "command" 或 "url"。' };
    }
    return { ok: true, kind: 'single-unnamed', server: single };
  }

  return parseNamedMap(parsed);
}

function detectIndent(text: string): string | number {
  const match = text.match(/\n([ \t]+)"/);
  return match ? match[1]! : 2;
}

/** 将解析出的多台原生服务定义合并到当前层级的 mcp.json，保留原有缩进与其他服务。 */
export function mergeImportedMcpJson(
  baseJson: string,
  imported: readonly ParsedImportServer[]
): { ok: true; json: string } | { ok: false; error: string } {
  const trimmed = baseJson.trim();
  const indent = trimmed ? detectIndent(baseJson) : 2;
  let root: Record<string, unknown>;
  if (!trimmed) {
    root = { mcpServers: {} };
  } else {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isPlainRecord(parsed)) {
        return { ok: false, error: '当前 mcp.json 顶层不是对象，请先在下方原生配置文件中修复后再导入。' };
      }
      root = { ...parsed };
    } catch {
      return { ok: false, error: '当前 mcp.json 存在语法错误，请先在下方原生配置文件中修复后再导入。' };
    }
  }

  const existingServers = isPlainRecord(root.mcpServers) ? { ...root.mcpServers } : {};
  for (const server of imported) {
    existingServers[server.name] = { ...server.raw };
  }
  root.mcpServers = existingServers;
  return { ok: true, json: `${JSON.stringify(root, null, indent)}\n` };
}

/** 提取当前层 mcp.json 里已定义的完整服务名（用于导入与跨层同名提示）。 */
export function extractDefinedServerNames(rawJson: string): Set<string> {
  const names = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) return names;
    for (const [name, entry] of Object.entries(parsed.mcpServers)) {
      if (isPlainRecord(entry) && ('command' in entry || 'url' in entry)) {
        names.add(name);
      }
    }
  } catch {
    // 坏文件时返回空集合，实际校验由保存阶段处理
  }
  return names;
}

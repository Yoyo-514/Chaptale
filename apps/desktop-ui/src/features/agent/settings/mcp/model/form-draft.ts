import type { McpExposureView, McpOAuthFormConfig, McpServerFormConfig } from '@chaptale/agent-host/protocol';

import { MCP_SERVER_NAME_RE } from './constants';

const WINDOWS_BARE_EXEC_RE = /^[A-Za-z]:[\\/].*\.(?:exe|cmd|bat|ps1|cjs|mjs|js)$/i;

let nextRowId = 1;
const allocRowId = () => nextRowId++;

export interface McpArgRow {
  id: number;
  value: string;
}

export interface McpKvRow {
  id: number;
  key: string;
  value: string;
  revealed: boolean;
}

export interface McpServerFormDraft {
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  args: McpArgRow[];
  env: McpKvRow[];
  cwd: string;
  url: string;
  headers: McpKvRow[];
  oauthClientId: string;
  oauthClientSecret: string;
  oauthClientSecretRevealed: boolean;
  oauthScope: string;
  description: string;
  exposure: McpExposureView;
  enabled: boolean;
  timeout: number | undefined;
}

export function createArgRow(value = ''): McpArgRow {
  return { id: allocRowId(), value };
}

export function createKvRow(key = '', value = '', revealed = false): McpKvRow {
  return { id: allocRowId(), key, value, revealed };
}

export function createEmptyMcpDraft(overrides?: Partial<McpServerFormDraft>): McpServerFormDraft {
  return {
    name: '',
    transport: 'stdio',
    command: '',
    args: [],
    env: [],
    cwd: '',
    url: '',
    headers: [],
    oauthClientId: '',
    oauthClientSecret: '',
    oauthClientSecretRevealed: false,
    oauthScope: '',
    description: '',
    exposure: 'codemode',
    enabled: true,
    timeout: undefined,
    ...overrides
  };
}

export function draftFromMcpConfig(name: string, config: McpServerFormConfig): McpServerFormDraft {
  if (config.transport === 'stdio') {
    return createEmptyMcpDraft({
      name,
      transport: 'stdio',
      command: config.command,
      args: (config.args ?? []).map(item => createArgRow(item)),
      env: Object.entries(config.env ?? {}).map(([key, value]) => createKvRow(key, value)),
      cwd: config.cwd ?? '',
      description: config.description ?? '',
      exposure: config.exposure,
      enabled: config.enabled,
      timeout: config.timeout
    });
  }
  return createEmptyMcpDraft({
    name,
    transport: 'http',
    url: config.url,
    headers: Object.entries(config.headers ?? {}).map(([key, value]) => createKvRow(key, value)),
    oauthClientId: config.oauth?.clientId ?? '',
    oauthClientSecret: config.oauth?.clientSecret ?? '',
    oauthScope: config.oauth?.scope ?? '',
    description: config.description ?? '',
    exposure: config.exposure,
    enabled: config.enabled,
    timeout: config.timeout
  });
}

export function draftHasAdvancedFields(draft: McpServerFormDraft): boolean {
  if (draft.timeout !== undefined) return true;
  if (draft.transport === 'stdio') return Boolean(draft.cwd.trim());
  return Boolean(draft.oauthClientId.trim() || draft.oauthClientSecret.trim() || draft.oauthScope.trim());
}

/**
 * 将粘贴进“命令”框的整条命令行拆成 command 与 args。
 * 保留 Windows 路径反斜杠，仅在双引号内处理 `\"` 转义；单个不带引号的带空格 Windows 可执行文件路径不拆。
 */
export function splitCommandLine(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  if (!/["']/.test(trimmed) && WINDOWS_BARE_EXEC_RE.test(trimmed)) return null;

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && trimmed[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }

  if (quote) return null;
  if (inToken) tokens.push(current);
  if (tokens.length < 2 || !tokens[0]) return null;
  return { command: tokens[0], args: tokens.slice(1) };
}

function collectKvRecord(
  rows: readonly McpKvRow[],
  label: string,
  caseInsensitive: boolean
): { ok: true; record: Record<string, string> } | { ok: false; error: string } {
  const record: Record<string, string> = {};
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) return { ok: false, error: `请填写第 ${i + 1} 项${label}的名称。` };
    const normalized = caseInsensitive ? key.toLowerCase() : key;
    if (seen.has(normalized)) return { ok: false, error: `${label}“${key}”重复，请合并后再保存。` };
    seen.add(normalized);
    record[key] = row.value;
  }
  return { ok: true, record };
}

export function buildMcpFormConfig(
  draft: McpServerFormDraft
): { ok: true; name: string; config: McpServerFormConfig } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: '请填写服务名称。' };
  if (!MCP_SERVER_NAME_RE.test(name)) {
    return { ok: false, error: '服务名称仅支持字母、数字、下划线与连字符。' };
  }

  if (draft.timeout !== undefined && (!Number.isFinite(draft.timeout) || draft.timeout <= 0)) {
    return { ok: false, error: '请求超时必须是大于 0 的秒数。' };
  }

  const description = draft.description.trim();
  const base = {
    enabled: draft.enabled,
    exposure: draft.exposure,
    ...(description ? { description } : {}),
    ...(draft.timeout !== undefined ? { timeout: draft.timeout } : {})
  };

  if (draft.transport === 'stdio') {
    const command = draft.command.trim();
    if (!command) return { ok: false, error: '请填写启动命令。' };
    const args = draft.args.map(item => item.value).filter(item => item.length > 0);
    const envResult = collectKvRecord(draft.env, '环境变量', false);
    if (!envResult.ok) return envResult;
    const cwd = draft.cwd.trim();
    return {
      ok: true,
      name,
      config: {
        ...base,
        transport: 'stdio',
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(envResult.record).length > 0 ? { env: envResult.record } : {}),
        ...(cwd ? { cwd } : {})
      }
    };
  }

  const url = draft.url.trim();
  if (!url) return { ok: false, error: '请填写服务地址。' };
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { ok: false, error: '服务地址必须以 http:// 或 https:// 开头。' };
    }
  } catch {
    return { ok: false, error: '服务地址格式不正确，请输入完整的 http:// 或 https:// 地址。' };
  }

  const headersResult = collectKvRecord(draft.headers, '请求头', true);
  if (!headersResult.ok) return headersResult;

  const oauth: McpOAuthFormConfig = {
    ...(draft.oauthClientId.trim() ? { clientId: draft.oauthClientId.trim() } : {}),
    ...(draft.oauthClientSecret.trim() ? { clientSecret: draft.oauthClientSecret.trim() } : {}),
    ...(draft.oauthScope.trim() ? { scope: draft.oauthScope.trim() } : {})
  };

  return {
    ok: true,
    name,
    config: {
      ...base,
      transport: 'http',
      url,
      ...(Object.keys(headersResult.record).length > 0 ? { headers: headersResult.record } : {}),
      ...(Object.keys(oauth).length > 0 ? { oauth } : {})
    }
  };
}

/** 与宿主服务指纹字段保持一致：用于编辑态提示授权将失效。 */
export function hasConnectionIdentityChanged(initial: McpServerFormConfig, draft: McpServerFormDraft): boolean {
  if (initial.transport !== draft.transport) return true;
  if (initial.transport === 'stdio') {
    if (initial.command !== draft.command.trim()) return true;
    if ((initial.cwd ?? '') !== draft.cwd.trim()) return true;
    const prevArgs = initial.args ?? [];
    const nextArgs = draft.args.map(item => item.value).filter(item => item.length > 0);
    if (prevArgs.length !== nextArgs.length) return true;
    return prevArgs.some((arg, index) => arg !== nextArgs[index]);
  }
  return initial.url !== draft.url.trim();
}

import type { McpSelectableExposure } from '@chaptale/agent-host/protocol';

export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

export const MCP_EXPOSURE_OPTIONS: readonly { value: McpSelectableExposure; label: string }[] = [
  { value: 'codemode', label: '脚本内调用' },
  { value: 'deferred', label: '按需搜索' },
  { value: 'direct', label: '直接可见' }
];

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

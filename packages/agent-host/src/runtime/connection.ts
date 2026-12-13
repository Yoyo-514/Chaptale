import type { ConnectionCredentials } from '../protocol/index.ts';

export function httpUrl(value: string): URL {
  const url = URL.parse(value);
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:')
    throw new Error('服务地址必须为有效的 HTTP 或 HTTPS 地址');
  return url;
}

/** 测试与保存都在宿主用已保存的来源重新核对，不能把对 B 的转用决定带到 C。 */
export function connectionPolicy(
  input: ConnectionCredentials,
  baseUrl: string | undefined,
  saved?: { baseUrl?: string; apiKey?: string } | null
) {
  const from = saved?.baseUrl === undefined ? undefined : httpUrl(saved.baseUrl).origin;
  const to = baseUrl === undefined ? undefined : httpUrl(baseUrl).origin;
  const sameOrigin = !!from && from === to;
  const transfer = input.transfer?.from === from && input.transfer?.to === to ? input.transfer : undefined;
  if (!input.clearApiKey && input.apiKey !== undefined && !input.apiKey.trim())
    throw new Error('API 密钥必须为非空凭据文本');
  const inherited = sameOrigin || transfer?.apiKey ? saved?.apiKey : undefined;
  return {
    sameOrigin,
    apiKey: input.clearApiKey ? undefined : (input.apiKey ?? inherited),
    headers(next?: Record<string, string>, previous?: Record<string, string>) {
      if (sameOrigin || !previous || !next) return next;
      const old = new Map(Object.entries(previous).map(([name, value]) => [name.toLowerCase(), value]));
      const selected = Object.entries(next).filter(
        ([name, value]) => old.get(name.toLowerCase()) !== value || transfer?.headers?.includes(name)
      );
      return selected.length ? Object.fromEntries(selected) : undefined;
    }
  };
}

import type { ConnectionCredentials } from './connection.ts';

export interface ModelRef {
  provider: string;
  id: string;
}

export interface ModelChoice extends ModelRef {
  name: string;
  /** 模型是否声明支持图片输入（来自原生模型 `input` 能力列表）。 */
  supportsImages?: boolean;
}

/** models.json 中的模型条目；界面未展示的原生字段原样保留。 */
export interface NativeModel {
  id: string;
  name?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  contextWindow?: number;
  maxTokens?: number;
  [field: string]: unknown;
}

/** models.json 中的供应商条目，不含密钥。 */
export interface NativeProvider {
  baseUrl?: string;
  api?: string;
  headers?: Record<string, string>;
  models?: NativeModel[];
  modelOverrides?: Record<string, { headers?: Record<string, string>; [field: string]: unknown }>;
  [field: string]: unknown;
}

export interface ProviderView {
  id: string;
  config: NativeProvider;
  hasApiKey: boolean;
  /** pi 内置服务的默认地址；不把原生凭据内容传到界面。 */
  defaultBaseUrl?: string;
  nativeCredential?: true;
}

/** 整体替换一个供应商，默认只在同源时沿用密钥。 */
export interface ProviderSave extends ConnectionCredentials {
  id: string;
  config: NativeProvider;
}

/** 按表单中的连接拉取模型列表，沿用与保存相同的凭据选择。 */
export interface ModelDiscovery extends ConnectionCredentials {
  id?: string;
  baseUrl: string;
  api: string;
  headers?: Record<string, string>;
}

export interface DiscoveredModel {
  id: string;
  name: string;
}

import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type {
  ConnectionCredentials,
  DiscoveredModel,
  ModelDiscovery,
  NativeProvider,
  ProviderSave,
  ProviderView
} from '../protocol/index.ts';
import { connectionPolicy, httpUrl } from './connection.ts';

type StoredProvider = NativeProvider & { apiKey?: string };
type NativeModels = { providers: Record<string, StoredProvider>; [field: string]: unknown };

function builtinAddress(id: string): string | undefined {
  const provider = getBuiltinProviders().find(name => name === id);
  if (!provider) return undefined;
  const urls = new Set(getBuiltinModels(provider).map(model => model.baseUrl));
  return urls.size === 1 ? urls.values().next().value : undefined;
}

function assertModelOrigin(baseUrl: string | undefined, modelUrl: string, modelId: string): void {
  if (!baseUrl || httpUrl(modelUrl).origin !== httpUrl(baseUrl).origin)
    throw new Error(`模型“${modelId}”使用不同服务地址，请为它建立单独的供应商`);
}

function connectionFields(config: StoredProvider | undefined) {
  if (!config) return undefined;
  const { baseUrl, api, apiKey, headers, authHeader, oauth } = config;
  const models = new Map(
    config.models
      ?.filter(item => item.api || item.baseUrl || item.headers)
      .map(item => [item.id, [item.api, item.baseUrl, item.headers]])
  );
  const overrides = new Map(
    Object.entries(config.modelOverrides ?? {})
      .filter(([, item]) => item.headers)
      .map(([id, item]) => [id, item.headers])
  );
  return { baseUrl, api, apiKey, headers, authHeader, oauth, models, overrides };
}

/** 设置界面直接编辑 pi 原生 models.json；写入后由运行时重新加载，失败时恢复原文件。 */
export class HostModelConfiguration {
  private queue: Promise<unknown> = Promise.resolve();
  private updating?: string;

  /** 请求开始前取当前目录中的模型；旧会话持有的地址不能搭配刷新后的凭据。 */
  requestModel(provider: string, id: string) {
    if (this.updating === provider) throw new Error('供应商配置正在保存，请稍后重试');
    const model = this.runtime.getModel(provider, id);
    if (!model) throw new Error('所选模型已移除，请重新选择模型');
    const address =
      this.runtime.getProvider(provider)?.baseUrl ??
      builtinAddress(provider) ??
      this.runtime.getModels(provider)[0]?.baseUrl;
    if (address) assertModelOrigin(address, model.baseUrl, id);
    return model;
  }

  private readonly file: string;
  private readonly runtime: ModelRuntime;

  constructor(directory: string, runtime: ModelRuntime) {
    this.file = join(directory, 'models.json');
    this.runtime = runtime;
  }

  async list(): Promise<ProviderView[]> {
    await this.queue;
    const { config } = await this.read();
    return Object.entries(config.providers).map(([id, { apiKey, ...provider }]) => {
      const defaultBaseUrl = builtinAddress(id) ?? provider.models?.[0]?.baseUrl;
      return {
        id,
        config: provider,
        hasApiKey: apiKey !== undefined,
        ...(defaultBaseUrl && { defaultBaseUrl }),
        ...(this.hasNativeCredential(id) && { nativeCredential: true as const })
      };
    });
  }

  private hasNativeCredential(id: string) {
    const status = this.runtime.getProviderAuthStatus(id);
    return status.source === 'stored' || status.source === 'runtime';
  }

  private policy(id: string, input: ConnectionCredentials, config: NativeProvider, previous?: StoredProvider) {
    const builtin = builtinAddress(id);
    const target = config.baseUrl ?? builtin ?? config.models?.[0]?.baseUrl;
    const policy = connectionPolicy(input, target, {
      baseUrl: previous?.baseUrl ?? builtin ?? previous?.models?.[0]?.baseUrl,
      apiKey: previous?.apiKey
    });
    if (!policy.sameOrigin && this.hasNativeCredential(id))
      throw new Error('此供应商有独立的 pi 凭据，更换服务时请使用新供应商标识');
    return { ...policy, target };
  }

  async save(input: ProviderSave, assertIdle?: (connectionChanged: boolean) => void): Promise<void> {
    const { id, config, apiKey } = input;
    if (!id.trim()) throw new Error('供应商标识不能为空');
    if ('apiKey' in config) throw new Error('API 密钥请在密钥栏填写');
    if (config.baseUrl !== undefined) httpUrl(config.baseUrl);
    if (apiKey !== undefined && (!apiKey.trim() || apiKey.startsWith('!')))
      throw new Error('API 密钥必须为非空凭据文本');
    return this.update(id, native => {
      const previous = native.providers[id];
      const policy = this.policy(id, input, config, previous);
      const next = structuredClone(config);
      next.headers = policy.headers(next.headers, previous?.headers);
      for (const model of next.models ?? []) {
        if (model.baseUrl !== undefined) assertModelOrigin(policy.target, model.baseUrl, model.id);
        if (model.headers)
          model.headers = policy.headers(model.headers, previous?.models?.find(item => item.id === model.id)?.headers);
      }
      for (const [key, override] of Object.entries(next.modelOverrides ?? {})) {
        if (override.headers)
          override.headers = policy.headers(override.headers, previous?.modelOverrides?.[key]?.headers);
      }
      native.providers[id] = { ...next, apiKey: policy.apiKey };
      assertIdle?.(!isDeepStrictEqual(connectionFields(previous), connectionFields(native.providers[id])));
    });
  }

  remove(id: string, assertIdle?: () => void): Promise<void> {
    return this.update(id, native => {
      assertIdle?.();
      delete native.providers[id];
    });
  }

  async discover(input: ModelDiscovery, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const { id, baseUrl, api, headers, apiKey } = input;
    if (api === 'anthropic-messages') throw new Error('该接口类型没有通用的模型列表接口');
    // 读取配置与解析 pi 凭据不能跨过另一次保存，网络请求不占用队列。
    const requestHeaders = await this.enqueue(async () => {
      const previous = id ? (await this.read()).config.providers[id] : undefined;
      const policy = this.policy(id ?? '', input, { baseUrl }, previous);
      const key =
        !input.clearApiKey && !apiKey && id && (policy.sameOrigin || policy.apiKey !== undefined)
          ? (await this.runtime.getAuth(id))?.auth.apiKey
          : policy.apiKey;
      const request: Record<string, string> = {
        Accept: 'application/json',
        ...policy.headers(headers, previous?.headers)
      };
      if (key && api === 'google-generative-ai') request['x-goog-api-key'] = key;
      else if (key) request.Authorization = `Bearer ${key}`;
      return request;
    });
    const url = httpUrl(`${baseUrl.replace(/\/+$/, '')}/models`);
    const response = await fetch(url, { headers: requestHeaders, signal });
    if (!response.ok) throw new Error(`模型列表请求失败：HTTP ${response.status}`);
    const body = (await response.json()) as { data?: unknown; models?: unknown };
    const items = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
    return items.flatMap((item: { id?: unknown; name?: unknown; displayName?: unknown }) => {
      const raw = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : '';
      // Google 的模型资源名带 models/ 前缀，请求时使用去掉前缀的 ID。
      const modelId = raw.replace(/^models\//, '');
      if (!modelId) return [];
      const label = typeof item.displayName === 'string' ? item.displayName : modelId;
      return [{ id: modelId, name: label }];
    });
  }

  private async read(): Promise<{ text?: string; config: NativeModels }> {
    try {
      const text = await readFile(this.file, 'utf8');
      return { text, config: JSON.parse(text) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { config: { providers: {} } };
    }
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(run);
    this.queue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  private update(id: string, change: (config: NativeModels) => void): Promise<void> {
    return this.enqueue(async () => {
      const { text, config } = await this.read();
      change(config);
      this.updating = id;
      try {
        await this.replace(JSON.stringify(config, null, 2) + '\n');
        const result = await this.runtime.refresh({ allowNetwork: false });
        const error = this.runtime.getError();
        if (!result.aborted && !result.errors.size && !error) return;
        await this.replace(text ?? '{\n  "providers": {}\n}\n');
        await this.runtime.refresh({ allowNetwork: false });
        throw new Error(error ? `模型配置无效，已恢复原配置：${error}` : '模型配置无法装配，已恢复原配置');
      } finally {
        this.updating = undefined;
      }
    });
  }

  private async replace(text: string): Promise<void> {
    const temporary = this.file + '.tmp';
    await writeFile(temporary, text);
    await rename(temporary, this.file);
  }
}

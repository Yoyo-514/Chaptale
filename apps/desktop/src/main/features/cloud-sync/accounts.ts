import { CLOUD_PROVIDER_LABELS, CLOUD_PROVIDERS } from '../../../bridge/cloud-sync';
import type { CloudAuthResult, CloudProvider, CloudSyncState } from '../../../bridge/cloud-sync';
import { runAuthorizationCodeFlow } from './oauth-flow';
import type { CloudProviderAdapter } from './providers/provider-port';
import type { CloudSyncStore } from './store';
import type { CloudCredentialResult } from './types';

type AccountOptions = {
  adapters: CloudProviderAdapter[];
  store: CloudSyncStore;
  openExternal: (url: string) => Promise<void>;
};

/** 账户可用性、凭据读取与授权生命周期；作品绑定和操作锁由服务编排。 */
export class CloudAccounts {
  private authorizing: CloudProvider | null = null;
  private controller: AbortController | null = null;

  constructor(private readonly options: AccountOptions) {}

  async getState(): Promise<CloudSyncState> {
    return {
      availability: CLOUD_PROVIDERS.map(provider => ({
        provider,
        configured: Boolean(this.adapter(provider)?.oauth())
      })),
      encryptionAvailable: await this.options.store.encryptionAvailable(),
      accounts: await this.options.store.listAccounts(),
      authorizing: this.authorizing
    };
  }

  async beginAuth(provider: CloudProvider, allowPlaintext = false): Promise<CloudAuthResult> {
    const adapter = this.adapter(provider);
    const oauth = adapter?.oauth();
    const label = CLOUD_PROVIDER_LABELS[provider];
    if (!adapter || !oauth) {
      return { ok: false, code: 'not-configured', message: `本构建未内置 ${label} 的应用凭据，无法登录` };
    }
    if (this.authorizing) {
      return {
        ok: false,
        code: 'failed',
        message: `正在等待 ${CLOUD_PROVIDER_LABELS[this.authorizing]} 的授权，请先完成或取消`
      };
    }

    this.authorizing = provider;
    const controller = new AbortController();
    this.controller = controller;
    try {
      if (!allowPlaintext && !(await this.options.store.encryptionAvailable())) {
        return { ok: false, code: 'failed', message: '系统加密不可用。请刷新账户后重新登录，选择是否允许未加密保存。' };
      }
      controller.signal.throwIfAborted();
      const flow = await runAuthorizationCodeFlow({
        ...oauth,
        openExternal: this.options.openExternal,
        signal: controller.signal
      });
      if (!flow.ok) return flow;
      const { credential, profile } = await adapter.exchangeCode({
        code: flow.code,
        codeVerifier: flow.codeVerifier,
        redirectUri: flow.redirectUri,
        signal: controller.signal
      });
      controller.signal.throwIfAborted();
      try {
        const account = await this.options.store.saveAccount({ provider, ...profile, credential, allowPlaintext });
        return { ok: true, account };
      } catch (error) {
        return {
          ok: false,
          code: 'failed',
          message: `${label} 登录凭据未保存：${error instanceof Error ? error.message : String(error)}`
        };
      }
    } catch (error) {
      return controller.signal.aborted
        ? { ok: false, code: 'canceled', message: '已取消登录' }
        : {
            ok: false,
            code: 'network',
            message: `换取 ${label} 凭据失败：${error instanceof Error ? error.message : String(error)}`
          };
    } finally {
      this.authorizing = null;
      this.controller = null;
    }
  }

  cancelAuth(): void {
    this.controller?.abort();
  }

  async requireCredential(provider: CloudProvider, accountId?: string): Promise<CloudCredentialResult> {
    const label = CLOUD_PROVIDER_LABELS[provider];
    const adapter = this.adapter(provider);
    if (!adapter?.oauth()) {
      return { ok: false, code: 'not-configured', message: `本构建未内置 ${label} 的应用凭据` };
    }
    let credential;
    try {
      credential = await this.options.store.readCredential(provider, accountId);
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        message: `读取 ${label} 本机凭据失败：${error instanceof Error ? error.message : String(error)}`
      };
    }
    if (!credential) {
      if (accountId !== undefined) {
        const accounts = await this.options.store.listBackupAccounts().catch(() => []);
        if (accounts.some(item => item.provider === provider)) {
          return { ok: false, code: 'not-signed-in', message: `${label} 账号已变更，请重新发起操作` };
        }
      }
      return { ok: false, code: 'not-signed-in', message: `请先登录 ${label}` };
    }
    return { ok: true, adapter, credential };
  }

  private adapter(provider: CloudProvider) {
    return this.options.adapters.find(item => item.id === provider);
  }
}

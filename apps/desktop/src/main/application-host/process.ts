import { shell, utilityProcess, type UtilityProcess } from 'electron';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { AgentClient, HostCommands, HostEvent } from '@chaptale/agent-host/protocol';
import type { ApplicationBootstrapOptions } from '@chaptale/app-host';
import type { ApplicationPacket, ApplicationRequest } from '@chaptale/app-host/protocol';
import type { CleanupFailure, CreationClient, CreationCommands, CreationEvent } from '@chaptale/creation/contracts';
import { RpcConnection } from '@chaptale/ui/client';

// 收尾确认只用于 Electron 业务进程，不改变共用宿主的请求和回执。
export type DesktopHostRequest = ApplicationRequest | { type: 'exit' };
export type DesktopHostPacket = ApplicationPacket | { type: 'drained' };

interface Connections {
  agent: RpcConnection<HostCommands, HostEvent>;
  creation: RpcConnection<CreationCommands, CreationEvent>;
}
interface DesktopProcessPlatform {
  fork?: typeof utilityProcess.fork;
  trashItem?: (file: string) => Promise<void>;
}
/** 宿主退出时附带的最近错误输出长度（字符）。 */
const stderrTailLength = 2000;

/** Agent 与作品共用一个业务进程；窗口卸载只解除订阅。 */
export class DesktopApplicationProcess {
  private readonly script: string;
  /** 启动宿主时才取目录：数据目录由作者在界面中确认后才可用。 */
  private readonly resolve: () => Promise<ApplicationBootstrapOptions>;
  private readonly forkProcess: typeof utilityProcess.fork;
  private readonly trashItem: (file: string) => Promise<void>;
  private readonly agentListeners = new Set<(event: HostEvent) => void>();
  private readonly creationListeners = new Set<(event: CreationEvent) => void>();
  private readonly ready = new Set<() => void>();
  private readonly exits = new Set<(message: string) => void>();
  private child?: UtilityProcess;
  private connection?: Promise<Connections>;
  private exited?: Promise<void>;
  private disposed = false;

  constructor(script: string, resolve: () => Promise<ApplicationBootstrapOptions>, platform?: DesktopProcessPlatform) {
    this.script = script;
    this.resolve = resolve;
    this.forkProcess =
      platform?.fork ?? ((modulePath, args, options) => utilityProcess.fork(modulePath, args, options));
    this.trashItem = platform?.trashItem ?? (file => shell.trashItem(file));
  }

  readonly agent: AgentClient = {
    request: async (method, input) => {
      const output = await (await this.connect()).agent.request(method, input);
      // 业务已经提交，逐个目录移入回收站。清理失败不抹掉已删除或替换的结果。
      if (
        method === 'deleteSessions' ||
        method === 'retrySessionCleanup' ||
        method === 'importWorkPackage' ||
        method === 'restoreWorkSnapshot' ||
        method === 'purgeWork'
      ) {
        const cleanupFailures = await this.trashFiles((output as { files: string[] }).files);
        if (cleanupFailures.length) return { ...(output as object), cleanupFailures } as typeof output;
      }
      if (method === 'removeSkill') {
        for (const file of (output as { files: string[] }).files) {
          await this.trashItem(file);
          await rm(dirname(file), { recursive: true, force: true });
        }
      }
      // 登录地址来自远程服务的 OAuth 元数据，只把 http、https 交给系统浏览器。
      if (method === 'startMcpSignIn') {
        const url = (output as { authorizationUrl?: string }).authorizationUrl;
        if (url && ['http:', 'https:'].includes(new URL(url).protocol)) await shell.openExternal(url);
      }
      return output;
    },
    subscribe: listener => {
      this.agentListeners.add(listener);
      return () => this.agentListeners.delete(listener);
    }
  };

  readonly creation: CreationClient = {
    request: async (method, input) => (await this.connect()).creation.request(method, input),
    subscribe: listener => {
      this.creationListeners.add(listener);
      return () => this.creationListeners.delete(listener);
    }
  };

  onReady(listener: () => void): () => void {
    this.ready.add(listener);
    return () => this.ready.delete(listener);
  }

  onExit(listener: (message: string) => void): () => void {
    this.exits.add(listener);
    return () => this.exits.delete(listener);
  }

  private connect(): Promise<Connections> {
    if (this.disposed) throw new Error('应用宿主已关闭');
    this.connection ??= this.resolve().then(
      options => this.spawn(options),
      error => {
        this.connection = undefined;
        throw error;
      }
    );
    return this.connection;
  }

  private async trashFiles(files: readonly string[]): Promise<CleanupFailure[]> {
    const failures: CleanupFailure[] = [];
    for (const file of files) {
      try {
        await this.trashItem(file);
      } catch (error) {
        failures.push({ path: file, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return failures;
  }

  private spawn(options: ApplicationBootstrapOptions): Promise<Connections> {
    if (this.disposed) throw new Error('应用宿主已关闭');
    const allowed = new Set([
      'path',
      'pathext',
      'comspec',
      'systemroot',
      'windir',
      'temp',
      'tmp',
      'home',
      'userprofile',
      'localappdata',
      'appdata'
    ]);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())));
    const child = this.forkProcess(this.script, [JSON.stringify(options)], {
      serviceName: 'Chaptale Application',
      env,
      stdio: 'pipe'
    });
    this.child = child;
    // 转发宿主输出到主进程终端；保留最近的错误输出，退出时附在错误里，打包后没有终端也能看到原因。
    let stderrTail = '';
    child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[application-host] ${chunk}`));
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(`[application-host] ${chunk}`);
      stderrTail = (stderrTail + chunk.toString()).slice(-stderrTailLength);
    });
    const send = (request: DesktopHostRequest) => {
      child.postMessage(request);
    };
    const clients: Connections = {
      agent: new RpcConnection(request => send({ type: 'agent', request })),
      creation: new RpcConnection(request => send({ type: 'creation', request }))
    };
    clients.agent.subscribe(event => {
      for (const listener of this.agentListeners) listener(event);
    });
    clients.creation.subscribe(event => {
      for (const listener of this.creationListeners) listener(event);
    });
    return new Promise<Connections>((resolve, reject) => {
      child.on('message', (message: DesktopHostPacket) => {
        switch (message.type) {
          case 'drained':
            // 同一端口按序投递。最后的回执交给客户端后，业务进程才可以退出。
            send({ type: 'exit' });
            break;
          case 'ready':
            resolve(clients);
            for (const listener of this.ready) listener();
            break;
          case 'failed':
            reject(new Error(message.error));
            break;
          case 'agent':
            clients.agent.receive(message.packet);
            break;
          case 'creation':
            clients.creation.receive(message.packet);
            break;
        }
      });
      this.exited = new Promise<void>(finished => {
        child.once('exit', code => {
          const detail = stderrTail.trim();
          const error = new Error(
            `应用宿主已退出（${code}），请重新连接；作品重新读取快照，会话重新打开历史${
              detail
                ? `
${detail}`
                : ''
            }`
          );
          clients.agent.disconnect(error);
          clients.creation.disconnect(error);
          reject(error);
          this.connection = undefined;
          this.child = undefined;
          if (!this.disposed) for (const listener of this.exits) listener(error.message);
          finished();
        });
      });
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.agentListeners.clear();
    this.creationListeners.clear();
    this.exits.clear();
    const child = this.child;
    if (!child) return;
    try {
      await this.connection;
    } catch {
      await this.exited;
      return;
    }
    child.postMessage({ type: 'shutdown' } satisfies ApplicationRequest);
    await this.exited;
  }
}

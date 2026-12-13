import { createHostApplication, type HostBootstrapOptions } from '@chaptale/agent-host/application';
import { CreationApplication } from '@chaptale/creation/application';
import { openCreationStorage, SchemaVersionError } from '@chaptale/storage';

import type { ApplicationPacket, ApplicationRequest } from './protocol.ts';

/** 启动参数只含可序列化的目录，平台可以原样跨进程传递。 */
export interface ApplicationBootstrapOptions {
  agent: Omit<HostBootstrapOptions, 'creation'>;
  creationDir: string;
}

/** 平台提供的收发方式，如 Electron 的进程端口或手机的原生桥。 */
export interface ApplicationTransport {
  send(packet: ApplicationPacket): void;
  /** 宿主就绪前调用一次，登记请求的接收方。 */
  receive(listener: (request: ApplicationRequest) => void): void;
}

async function open(options: ApplicationBootstrapOptions) {
  const author = new CreationApplication(await openCreationStorage({ rootDir: options.creationDir }));
  try {
    // 作品工具与作者入口共用同一个作品应用，待审修改和正式修订只有一个写入协调器。
    return { author, agent: await createHostApplication({ ...options.agent, creation: author }) };
  } catch (error) {
    author.close();
    throw error;
  }
}

/**
 * 在当前进程里运行应用宿主：装配作品应用与 Agent，按来源分发请求，直到收到 shutdown。
 * 启动失败时送出 failed 并拒绝；关闭完成后兑现。是否退出进程由平台决定。
 */
export async function serveApplication(
  options: ApplicationBootstrapOptions,
  transport: ApplicationTransport
): Promise<void> {
  const send = (packet: ApplicationPacket) => transport.send(packet);
  const { author, agent } = await open(options).catch((error: unknown) => {
    send({
      type: 'failed',
      error:
        error instanceof SchemaVersionError
          ? `应用宿主启动失败：${error.message}`
          : '应用宿主启动失败，请检查本机配置、作品库与目录权限'
    });
    throw error;
  });
  const pendingCreation = new Set<Promise<void>>();
  let closing = false;
  agent.subscribe(event => send({ type: 'agent', packet: { type: 'event', event } }));
  author.subscribe(event => send({ type: 'creation', packet: { type: 'event', event } }));
  return new Promise<void>((resolve, reject) => {
    transport.receive(data => {
      if (closing) {
        if (data.type !== 'shutdown')
          send({
            type: data.type,
            packet: { type: 'reply', reply: { id: data.request.id, ok: false, error: '应用宿主正在关闭' } }
          });
        return;
      }
      switch (data.type) {
        case 'shutdown': {
          closing = true;
          // 两路入口同时收尾，Agent 先中断生成与授权，不因作品文件交换而继续运行。
          const writing = Promise.allSettled(pendingCreation);
          void agent
            .dispose()
            .finally(async () => {
              await writing;
              author.close();
            })
            .then(resolve, reject);
          break;
        }
        case 'creation': {
          const pending = author.execute(data.request.command).then(value => {
            send({ type: 'creation', packet: { type: 'reply', reply: { id: data.request.id, ok: true, value } } });
          });
          pendingCreation.add(pending);
          void pending.finally(() => pendingCreation.delete(pending));
          break;
        }
        case 'agent':
          void agent.execute(data.request.command).then(
            value =>
              send({ type: 'agent', packet: { type: 'reply', reply: { id: data.request.id, ok: true, value } } }),
            error =>
              send({
                type: 'agent',
                packet: {
                  type: 'reply',
                  reply: {
                    id: data.request.id,
                    ok: false,
                    error: error instanceof Error ? error.message : 'Agent 请求失败'
                  }
                }
              })
          );
          break;
      }
    });
    send({ type: 'ready' });
  });
}

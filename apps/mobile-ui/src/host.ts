import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

import type { AgentClient, HostCommands, HostEvent } from '@chaptale/agent-host/protocol';
import type { ApplicationPacket, ApplicationRequest } from '@chaptale/app-host/protocol';
import type { CreationClient, CreationCommands, CreationEvent } from '@chaptale/creation/contracts';
import { RpcConnection } from '@chaptale/ui/client';

/** 原生层运行的 Node 宿主；包以 JSON 文本传递，原生层不解释业务内容。 */
interface NodeHostPlugin {
  /** 宿主就绪后兑现；启动失败时以宿主给出的原因拒绝。 */
  connect(): Promise<void>;
  send(options: { data: string }): Promise<void>;
  addListener(event: 'packet', listener: (packet: { data: string }) => void): Promise<PluginListenerHandle>;
}

const nodeHost = registerPlugin<NodeHostPlugin>('NodeHost');

export interface HostClients {
  agent: AgentClient;
  creation: CreationClient;
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string')
    return new Error(error.message);
  return new Error(String(error));
}

/** 连接应用进程内的宿主，把一条连接拆成 Agent 与作品两路客户端。 */
export async function connectHost(): Promise<HostClients> {
  let agent: RpcConnection<HostCommands, HostEvent>;
  let creation: RpcConnection<CreationCommands, CreationEvent>;
  const send = async (request: ApplicationRequest): Promise<void> => {
    try {
      await nodeHost.send({ data: JSON.stringify(request) });
    } catch (error) {
      const failure = toError(error);
      // 进程内 Node 宿主共用一条套接字，写失败时整条连接已断开。
      agent.disconnect(failure);
      creation.disconnect(failure);
      throw failure;
    }
  };
  agent = new RpcConnection<HostCommands, HostEvent>(request => send({ type: 'agent', request }));
  creation = new RpcConnection<CreationCommands, CreationEvent>(request => send({ type: 'creation', request }));
  await nodeHost.addListener('packet', ({ data }) => {
    const packet = JSON.parse(data) as ApplicationPacket;
    if (packet.type === 'agent') agent.receive(packet.packet);
    else if (packet.type === 'creation') creation.receive(packet.packet);
  });
  await nodeHost.connect();
  return { agent, creation };
}

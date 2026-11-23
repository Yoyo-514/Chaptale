/** 界面与应用宿主之间的传输包：只有类型，界面可以导入。 */
import type { HostCommands, HostEvent } from '@chaptale/agent-host/protocol';
import type { RpcPacket, RpcRequest } from '@chaptale/contracts';
import type { CreationCommands, CreationEvent } from '@chaptale/creation/contracts';

/** 一条连接承载两路业务，命令和事件按来源分别处理。 */
export type ApplicationRequest =
  | { type: 'agent'; request: RpcRequest<HostCommands> }
  | { type: 'creation'; request: RpcRequest<CreationCommands> }
  | { type: 'shutdown' };

export type ApplicationPacket =
  | { type: 'agent'; packet: RpcPacket<HostEvent> }
  | { type: 'creation'; packet: RpcPacket<CreationEvent> }
  | { type: 'ready' }
  | { type: 'failed'; error: string };

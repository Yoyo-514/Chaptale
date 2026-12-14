import { serveApplication, type ApplicationBootstrapOptions } from '@chaptale/app-host';

import type { DesktopHostPacket, DesktopHostRequest } from './process';

// ParentPort 是 Electron 进程 IPC；消息与 DOM Window.postMessage 无关。
const parent = process.parentPort!;
const send = (packet: DesktopHostPacket) => parent.postMessage(packet);

void serveApplication(JSON.parse(process.argv[2]) as ApplicationBootstrapOptions, {
  send,
  receive: listener =>
    parent.on('message', ({ data }: { data: DesktopHostRequest }) => {
      if (data.type === 'exit') process.exit(0);
      listener(data);
    })
}).then(
  // postMessage 返回时主进程可能还没收到最后一条回执，不能直接退出。
  () => send({ type: 'drained' }),
  () => process.exit(1)
);

import { serveApplication, type ApplicationBootstrapOptions } from '@chaptale/app-host';

// ParentPort 是 Electron 进程 IPC；消息与 DOM Window.postMessage 无关。
const parent = process.parentPort!;

void serveApplication(JSON.parse(process.argv[2]) as ApplicationBootstrapOptions, {
  send: packet => parent.postMessage(packet),
  receive: listener => parent.on('message', ({ data }) => listener(data))
}).then(
  () => process.exit(0),
  () => process.exit(1)
);

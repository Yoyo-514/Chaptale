# @chaptale/app-host

应用宿主：在一个 Node 进程里装配作品应用和 Agent，通过平台提供的一条连接收发请求、回复与事件。桌面的 Electron 业务进程和手机的嵌入式 Node 共用这里的代码，各自只写收发方式。

```ts
import { serveApplication } from '@chaptale/app-host';

await serveApplication(options, {
  send: packet => port.postMessage(packet),
  receive: listener => port.on('message', ({ data }) => listener(data))
});
```

- 启动成功后送出 `ready`；失败时送出 `failed` 并拒绝，库结构版本错误的原因原样带给作者。
- `creation` 与 `agent` 请求分别交给作品应用和 Agent，回复带原请求的 `id`。
- 收到 `shutdown` 后先等已接收的作品请求回复，再释放 Agent 和作品库，然后兑现。是否退出进程由平台决定。

`@chaptale/app-host/protocol` 只有 `ApplicationRequest`、`ApplicationPacket` 两个类型，界面可以导入；主入口依赖 Node 与 SQLite，界面不能导入。

```sh
pnpm --filter @chaptale/app-host typecheck
pnpm --filter @chaptale/app-host test
```

测试使用真实的存储和 Agent 装配，收发两端在内存里。

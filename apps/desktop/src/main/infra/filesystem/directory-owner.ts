import { once } from 'node:events';
import { lstatSync, unlinkSync, type BigIntStats } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';

/** 用实际目录的设备号和文件号识别同一位置，路径别名也不会打开两次。 */
function address(kind: 'config' | 'data', directory: BigIntStats): string {
  const name = `chaptale-${kind}-${directory.dev}-${directory.ino}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  return `/tmp/${name}.sock`;
}

/** 本机 IPC 地址只能由一个实例监听。后来的实例通过连接通知它，不传递命令或数据。 */
export async function claimDirectory(kind: 'config' | 'data', directory: BigIntStats): Promise<Server | undefined> {
  const endpoint = address(kind, directory);
  const owner = createServer(socket => socket.end());
  try {
    await once(owner.listen(endpoint), 'listening');
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
  }

  // 数据目录不需要唤起窗口。命名管道和抽象套接字随进程释放，地址占用就说明仍有使用者。
  if (kind === 'data' && process.platform !== 'darwin') return undefined;
  const socketFile = process.platform === 'darwin' ? lstatSync(endpoint, { throwIfNoEntry: false }) : undefined;
  try {
    // 等已有实例接下通知并关闭连接，再退出，避免它还没处理通知就断开管道。
    await once(createConnection(endpoint).resume(), 'close');
    return undefined;
  } catch (error) {
    // 监听者在连接前退出时，重新争取地址。macOS 异常退出后只清理刚才拒绝连接的旧套接字。
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
    if (code === 'ECONNREFUSED' && socketFile?.isSocket()) {
      const current = lstatSync(endpoint, { throwIfNoEntry: false });
      if (current?.ino === socketFile.ino) unlinkSync(endpoint);
    }
    await once(owner.listen(endpoint), 'listening');
    return owner;
  }
}

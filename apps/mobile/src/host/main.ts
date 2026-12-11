import { Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { serveApplication } from '@chaptale/app-host';

import { withMobileFileCleanup } from './cleanup.ts';

// 原生层传入一条 Unix 套接字的描述符和应用私有目录；每行一个 JSON 包。
const [descriptor, rootDir] = process.argv.slice(2);
const socket = new Socket({ fd: Number(descriptor) });
const dataDir = join(rootDir, 'data');
const hostRoot = join(rootDir, 'pi');

// 手机上应用与 Node 同生共死：不处理 shutdown 之后的退出，启动失败的原因已经由 failed 包送给界面。
void serveApplication(
  {
    creationDir: dataDir,
    agent: {
      cwd: join(hostRoot, 'work'),
      configDir: join(hostRoot, 'config'),
      agentDir: join(hostRoot, 'agent'),
      sessionDir: join(dataDir, 'sessions'),
      generatedDir: join(dataDir, 'generated'),
      settingsFile: join(hostRoot, 'settings.json')
    }
  },
  withMobileFileCleanup({
    send: packet => void socket.write(`${JSON.stringify(packet)}\n`),
    receive: listener => void createInterface({ input: socket }).on('line', line => listener(JSON.parse(line)))
  })
).catch((error: unknown) => console.error(error));

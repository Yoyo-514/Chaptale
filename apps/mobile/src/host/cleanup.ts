import { rm } from 'node:fs/promises';

import type { ApplicationTransport } from '@chaptale/app-host';
import type { ApplicationPacket } from '@chaptale/app-host/protocol';

/**
 * 手机端没有系统回收站；`deleteSessions` 在宿主里关闭会话并返回历史文件路径后，
 * 由平台包装层直接删除应用私有目录下的对应文件，再把结果回执给界面。
 */
export function withMobileFileCleanup(
  transport: ApplicationTransport,
  removeFile: (file: string) => Promise<void> = file => rm(file, { force: true })
): ApplicationTransport {
  const deleteRequests = new Set<string>();
  return {
    receive(listener) {
      transport.receive(request => {
        if (request.type === 'agent' && request.request.command.method === 'deleteSessions') {
          deleteRequests.add(request.request.id);
        }
        listener(request);
      });
    },
    send(packet) {
      if (
        packet.type !== 'agent' ||
        packet.packet.type !== 'reply' ||
        !deleteRequests.delete(packet.packet.reply.id) ||
        !packet.packet.reply.ok
      ) {
        transport.send(packet);
        return;
      }
      const { id, value } = packet.packet.reply;
      const files = (value as { files: string[] }).files;
      void Promise.all(files.map(file => removeFile(file))).then(
        () => transport.send(packet),
        (error: unknown) => {
          const failure: ApplicationPacket = {
            type: 'agent',
            packet: {
              type: 'reply',
              reply: {
                id,
                ok: false,
                error: error instanceof Error ? error.message : '删除历史会话文件失败'
              }
            }
          };
          transport.send(failure);
        }
      );
    }
  };
}

import { rm } from 'node:fs/promises';

import type { ApplicationTransport } from '@chaptale/app-host';
import type { ApplicationPacket } from '@chaptale/app-host/protocol';

interface CleanupFailure {
  path: string;
  message: string;
}

const CLEANUP_METHODS = new Set([
  'deleteSessions',
  'retrySessionCleanup',
  'importWorkPackage',
  'restoreWorkSnapshot',
  'purgeWork'
]);

/**
 * 手机端没有系统回收站；宿主的会话删除、作品覆盖导入、恢复与清空在提交完成后返回待清理路径，
 * 由平台包装层直接删除应用私有目录下的对应文件或目录，再把结果回执给界面。
 */
export function withMobileFileCleanup(
  transport: ApplicationTransport,
  removeFile: (file: string) => Promise<void> = file => rm(file, { recursive: true, force: true })
): ApplicationTransport {
  const trackedRequests = new Set<string>();

  async function removeBestEffort(files: readonly string[]): Promise<CleanupFailure[]> {
    const failures: CleanupFailure[] = [];
    for (const file of files) {
      try {
        await removeFile(file);
      } catch (error) {
        failures.push({ path: file, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return failures;
  }

  return {
    receive(listener) {
      transport.receive(request => {
        if (request.type === 'agent' && CLEANUP_METHODS.has(request.request.command.method))
          trackedRequests.add(request.request.id);
        listener(request);
      });
    },
    send(packet) {
      if (packet.type !== 'agent' || packet.packet.type !== 'reply') {
        transport.send(packet);
        return;
      }
      if (!trackedRequests.delete(packet.packet.reply.id) || !packet.packet.reply.ok) {
        transport.send(packet);
        return;
      }

      const { id, value } = packet.packet.reply;
      const files = (value as { files: string[] }).files;

      // 业务已提交，不因清理失败抹掉成功回执。
      void removeBestEffort(files).then(cleanupFailures => {
        if (cleanupFailures.length === 0) {
          transport.send(packet);
          return;
        }
        const enriched: ApplicationPacket = {
          type: 'agent',
          packet: {
            type: 'reply',
            reply: {
              id,
              ok: true,
              value: { ...(value as object), cleanupFailures }
            }
          }
        };
        transport.send(enriched);
      });
    }
  };
}

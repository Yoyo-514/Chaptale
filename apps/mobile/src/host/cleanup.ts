import { rm } from 'node:fs/promises';

import type { ApplicationTransport } from '@chaptale/app-host';
import type { ApplicationPacket } from '@chaptale/app-host/protocol';

type CleanupMode = 'strict' | 'best-effort';

interface CleanupFailure {
  path: string;
  message: string;
}

const BEST_EFFORT_METHODS = new Set(['importWorkPackage', 'restoreWorkSnapshot', 'purgeWork']);

/**
 * 手机端没有系统回收站；宿主的会话删除、作品覆盖导入、恢复与清空在提交完成后返回待清理路径，
 * 由平台包装层直接删除应用私有目录下的对应文件或目录，再把结果回执给界面。
 */
export function withMobileFileCleanup(
  transport: ApplicationTransport,
  removeFile: (file: string) => Promise<void> = file => rm(file, { recursive: true, force: true })
): ApplicationTransport {
  const trackedRequests = new Map<string, CleanupMode>();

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
        if (request.type === 'agent') {
          const method = request.request.command.method;
          if (method === 'deleteSessions') trackedRequests.set(request.request.id, 'strict');
          else if (BEST_EFFORT_METHODS.has(method)) trackedRequests.set(request.request.id, 'best-effort');
        }
        listener(request);
      });
    },
    send(packet) {
      if (packet.type !== 'agent' || packet.packet.type !== 'reply') {
        transport.send(packet);
        return;
      }
      const mode = trackedRequests.get(packet.packet.reply.id);
      if (!mode) {
        transport.send(packet);
        return;
      }
      trackedRequests.delete(packet.packet.reply.id);
      if (!packet.packet.reply.ok) {
        transport.send(packet);
        return;
      }

      const { id, value } = packet.packet.reply;
      const files = (value as { files: string[] }).files;

      if (mode === 'strict') {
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
        return;
      }

      // 覆盖导入、恢复与永久清空已在宿主提交，不因旧目录清理失败抹掉业务回执。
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

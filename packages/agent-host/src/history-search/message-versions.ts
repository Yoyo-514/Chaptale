import type { SessionTreeNode } from '@earendil-works/pi-coding-agent';
import { dirname } from 'node:path';

import { messageSiblings } from '../conversation/session-tree.ts';
import type { HistoryMessageVersion } from '../protocol/index.ts';
import { HostSessionOpenError, openHostSessionManager } from '../session/session-storage.ts';
import { historyMessage } from './history-file.ts';

/** 只留消息到所属版本的映射，不保留 SDK 会话或历史全文。分叉前的共同消息没有版本。 */
export async function readMessageVersions(file: string): Promise<Map<string, HistoryMessageVersion>> {
  const versions = new Map<string, HistoryMessageVersion>();
  let manager;
  try {
    manager = await openHostSessionManager({ file, cwd: async () => dirname(file) });
  } catch (error) {
    // 损坏或旧格式的历史仍可按完好的消息行搜索，不为它推断版本。
    if (error instanceof HostSessionOpenError && ['recovery-required', 'unsupported-version'].includes(error.code))
      return versions;
    throw error;
  }
  const current = new Set(manager.getBranch().map(entry => entry.id));
  type Path = {
    nodes: SessionTreeNode[];
    version?: HistoryMessageVersion;
    pending?: Pick<HistoryMessageVersion, 'index' | 'total'>;
  };
  const paths: Path[] = [{ nodes: manager.getTree() }];
  for (let path = paths.pop(); path; path = paths.pop()) {
    const siblings = path.nodes.length > 1 ? messageSiblings(path.nodes) : path.nodes;
    for (const [index, { entry, children }] of siblings.entries()) {
      let pending = siblings.length > 1 ? { index: index + 1, total: siblings.length } : path.pending;
      let version = path.version;
      if (entry.type === 'message') {
        // 分叉处可能先补写指令或模式；真正标识版本的是随后发出的作者消息。
        if (pending && entry.message.role === 'user') {
          const message = historyMessage(entry);
          // 分叉消息无法读取时，保留索引命中，不向界面返回不完整的版本分组。
          if (!message) return new Map();
          version = {
            ...pending,
            entryId: entry.id,
            text: message.text,
            current: current.has(entry.id)
          };
          pending = undefined;
        }
        if (version && (entry.message.role === 'user' || entry.message.role === 'assistant'))
          versions.set(entry.id, version);
      }
      if (children.length) paths.push({ nodes: children, version, pending });
    }
  }
  return versions;
}

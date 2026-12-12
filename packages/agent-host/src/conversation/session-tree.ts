import type { AgentSession, SessionEntry, SessionManager, SessionTreeNode } from '@earendil-works/pi-coding-agent';

import {
  normalizeInstructions,
  normalizeMode,
  normalizePreset,
  type SessionInstructions
} from '../instructions/instructions.ts';
import {
  branchCursorEntryType,
  type EditMode,
  imageGenerationPolicyEntryType,
  instructionsEntryType,
  type MessageBranch,
  modeEntryType
} from '../protocol/index.ts';

/** 当前分支上最近一次的指令、模式与可选生图覆写记录；指令或模式无效时抛错。 */
export function sessionRecords(branch: SessionEntry[]): {
  instructions?: SessionInstructions;
  mode?: EditMode;
  imageGenerationEnabled?: boolean | null;
} {
  let instructions: SessionInstructions | undefined;
  let mode: EditMode | undefined;
  let hasImagePolicy = false;
  let imageGenerationEnabled: boolean | null | undefined;
  for (let index = branch.length - 1; index >= 0 && (!instructions || !mode || !hasImagePolicy); index--) {
    const entry = branch[index];
    if (entry.type !== 'custom') continue;
    const data = entry.data as { entries?: unknown; preset?: unknown; mode?: unknown; enabled?: unknown } | undefined;
    if (!instructions && entry.customType === instructionsEntryType) {
      instructions = {
        // 引入专业编辑之前的会话共用创作模型记忆。
        preset: data?.preset === undefined ? 'writer' : normalizePreset(data.preset),
        entries: normalizeInstructions(data?.entries)
      };
    } else if (!mode && entry.customType === modeEntryType) {
      mode = normalizeMode(data?.mode);
    } else if (!hasImagePolicy && entry.customType === imageGenerationPolicyEntryType) {
      if (data?.enabled === null || typeof data?.enabled === 'boolean') {
        imageGenerationEnabled = data.enabled;
        hasImagePolicy = true;
      }
    }
  }
  return { instructions, mode, ...(hasImagePolicy ? { imageGenerationEnabled } : {}) };
}

function hasConversationMessage(node: SessionTreeNode): boolean {
  if (
    node.entry.type === 'message' &&
    (node.entry.message.role === 'user' || node.entry.message.role === 'assistant')
  ) {
    return true;
  }
  return node.children.some(hasConversationMessage);
}

/** 指令、游标等纯记录不占消息版本号；顺序沿用 pi 的原生会话树。 */
export function messageSiblings(nodes: SessionTreeNode[]): SessionTreeNode[] {
  return nodes.filter(hasConversationMessage);
}

function latestLeafId(node: SessionTreeNode): string {
  let current = node;
  while (current.children.length > 0) {
    const conversational = current.children.filter(hasConversationMessage);
    current = (conversational.at(-1) ?? current.children.at(-1))!;
  }
  return current.entry.id;
}

/** 经过 entryId 的分支最新的叶子，取法与分叉点的切换目标一致。 */
export function latestLeafThrough(manager: SessionManager, entryId: string): string {
  const pending = manager.getTree();
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.entry.id === entryId) return latestLeafId(node);
    pending.push(...node.children);
  }
  throw new Error('这份历史里没有要查看的消息');
}

/** 计算当前活动分支上各分叉点对应的兄弟分支序号与前后切换目标。 */
export function branchMap(manager: SessionManager, branchIds: ReadonlySet<string>): Map<string, MessageBranch> {
  const map = new Map<string, MessageBranch>();
  let siblings = manager.getTree();
  while (siblings.length > 0) {
    const active = siblings.find(node => branchIds.has(node.entry.id));
    if (!active) break;
    const visible = messageSiblings(siblings);
    const index = visible.indexOf(active);
    if (visible.length > 1 && index !== -1) {
      let cursor: SessionTreeNode | undefined = active;
      while (cursor && !(cursor.entry.type === 'message' && cursor.entry.message.role === 'user')) {
        cursor = cursor.children.find(child => branchIds.has(child.entry.id));
      }
      map.set(cursor?.entry.id ?? active.entry.id, {
        index: index + 1,
        total: visible.length,
        ...(index > 0 && { prevLeafId: latestLeafId(visible[index - 1]!) }),
        ...(index + 1 < visible.length && { nextLeafId: latestLeafId(visible[index + 1]!) })
      });
    }
    siblings = active.children;
  }
  return map;
}

/** 回退到目标作者消息之前以原地分叉，并补齐当前会话生效的指令、模式与生图策略记录。 */
export async function rewindForMessageEdit(
  session: AgentSession,
  entryId: string,
  instructions: SessionInstructions,
  mode: EditMode,
  imageGenerationEnabled?: boolean | null
): Promise<void> {
  const manager = session.sessionManager;
  const entry = manager.getEntry(entryId);
  if (!entry || entry.type !== 'message' || entry.message.role !== 'user') throw new Error('目标作者消息不存在');
  await session.navigateTree(entryId);
  const records = sessionRecords(manager.getBranch());
  if (JSON.stringify(records.instructions) !== JSON.stringify(instructions)) {
    manager.appendCustomEntry(instructionsEntryType, instructions);
  }
  if (records.mode !== mode) {
    manager.appendCustomEntry(modeEntryType, { mode });
  }
  if ((records.imageGenerationEnabled ?? null) !== (imageGenerationEnabled ?? null)) {
    manager.appendCustomEntry(imageGenerationPolicyEntryType, { enabled: imageGenerationEnabled ?? null });
  }
}

/** 切换到目标分支叶子并写入分支游标，使重新打开历史文件时保持同一分支。 */
export async function navigateToBranchLeaf(
  session: AgentSession,
  leafId: string
): Promise<ReturnType<typeof sessionRecords>> {
  const manager = session.sessionManager;
  if (!manager.getEntry(leafId)) throw new Error('目标分支节点不存在');
  const previousLeafId = manager.getLeafId();
  if (previousLeafId !== leafId) {
    manager.branch(leafId);
    const cursorId = manager.appendCustomEntry(branchCursorEntryType, {});
    if (previousLeafId === null) manager.resetLeaf();
    else manager.branch(previousLeafId);
    await session.navigateTree(cursorId);
  }
  return sessionRecords(manager.getBranch());
}

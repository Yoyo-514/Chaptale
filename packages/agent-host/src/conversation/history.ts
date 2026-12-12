import type { SessionManager } from '@earendil-works/pi-coding-agent';

import type { SessionInstructions } from '../instructions/instructions.ts';
import { type ChatMessage, type EditMode, imageArchivedEntryType, type ReadonlyHistory } from '../protocol/index.ts';
import { type DamagedHistory, isWellFormedMessage, readDamagedHistory } from '../session/session-storage.ts';
import { messageView, type SdkMessage, transcriptView } from './message-view.ts';
import { sessionRecords } from './session-tree.ts';

/** 打开历史的结论：完整历史可继续对话；损坏或缺少记录的只能查看。 */
export type SessionHistory =
  | { kind: 'live'; instructions: SessionInstructions; mode: EditMode; imageGenerationEnabled: boolean | null }
  | { kind: 'readonly'; sessionId: string | null; name?: string; readonly: ReadonlyHistory; messages: ChatMessage[] };

const readonlyMessages = {
  incomplete: '缺少指令或修改模式记录，对话不完整，只能查看，不能继续',
  invalid: '指令或修改模式记录无效，只能查看，不能继续；原文件未修改',
  damaged: '会话历史部分损坏，只能查看，不能继续；原文件未修改'
};

/** 损坏历史按文件顺序显示能识别的消息，其余行计入坏行。 */
function damagedMessages(history: DamagedHistory): { messages: ChatMessage[]; lines: number[] } {
  const archivedImages = new Map<string, string>();
  for (const { value } of history.entries) {
    if (value.type !== 'custom' || value.customType !== imageArchivedEntryType) continue;
    const data = value.data as { attachmentId?: unknown; entryId?: unknown } | undefined;
    if (typeof data?.attachmentId === 'string' && typeof data.entryId === 'string') {
      archivedImages.set(data.attachmentId, data.entryId);
    }
  }
  const messages: ChatMessage[] = [];
  const lines = [...history.damagedLines];
  for (const { line, value } of history.entries) {
    if (value.type !== 'message') continue;
    if (isWellFormedMessage(value.message)) {
      // SAFETY: isWellFormedMessage 已确认 role 与 content 的形状；messageView 只读取这些字段及可选的 toolName/isError/stopReason/errorMessage。
      const view = messageView(value.message as SdkMessage, undefined, archivedImages);
      // 会话搜索按记录 ID 定位命中的消息。
      if (typeof value.id === 'string') view.entryId = value.id;
      messages.push(view);
    } else lines.push(line);
  }
  // lines 是本函数内的副本，原地排序不影响调用方；当前 lib 不提供 toSorted。
  return { messages, lines: lines.sort((a, b) => a - b) };
}

function readonlyFrom(manager: SessionManager, reason: ReadonlyHistory['reason'], message: string): SessionHistory {
  const messages = transcriptView(manager);
  return {
    kind: 'readonly',
    sessionId: manager.getSessionId(),
    name: manager.getSessionName(),
    readonly: { reason, message, lines: [] },
    messages
  };
}

/** 根据会话池已读取的历史判定能否继续；不创建 AgentSession，不修复、不写入原文件。 */
export function sessionHistory(manager: SessionManager, archived = false): SessionHistory {
  let records: ReturnType<typeof sessionRecords>;
  try {
    records = sessionRecords(manager.getBranch());
  } catch {
    return readonlyFrom(manager, 'damaged', readonlyMessages.invalid);
  }
  const { instructions, mode, imageGenerationEnabled } = records;
  if (!instructions || !mode) return readonlyFrom(manager, 'incomplete', readonlyMessages.incomplete);
  if (archived) return readonlyFrom(manager, 'archived', '这是从作品备份恢复的会话，只能查看。');
  return { kind: 'live', instructions, mode, imageGenerationEnabled: imageGenerationEnabled ?? null };
}

/** JSONL 损坏时逐行读取能识别的消息，只读打开。 */
export async function damagedHistory(file: string): Promise<SessionHistory> {
  const history = await readDamagedHistory(file);
  const { messages, lines } = damagedMessages(history);
  const header = history.entries[0]?.value;
  const sessionId = header?.type === 'session' && typeof header.id === 'string' && header.id ? header.id : null;
  return {
    kind: 'readonly',
    sessionId,
    readonly: { reason: 'damaged', message: readonlyMessages.damaged, lines },
    messages
  };
}

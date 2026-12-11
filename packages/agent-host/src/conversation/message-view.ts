import { type AgentSession, type SessionManager, sessionEntryToContextMessages } from '@earendil-works/pi-coding-agent';

import { type ChatMessage, imageArchivedEntryType, reviewResultsMessageType } from '../protocol/index.ts';
import { branchMap } from './session-tree.ts';
import { nestedToolError, toolResultInfo, type ToolTargetLookup } from './tool-result-info.ts';
import { decodeUserPrompt } from './user-prompt.ts';

export type SdkMessage = AgentSession['messages'][number];

function applyUserText(view: ChatMessage, raw: string) {
  if (view.role !== 'user') {
    view.text = raw;
    return;
  }
  const decoded = decodeUserPrompt(raw);
  view.text = decoded.text;
  if (decoded.editorContext) view.editorContext = decoded.editorContext;
  if (decoded.references?.length) view.references = decoded.references;
  if (decoded.attachments?.length) view.attachments = decoded.attachments;
  if (decoded.skill) view.skill = decoded.skill;
}

/** 从原生会话记录中提取“会话生成图附件 ID -> 已归档资料树条目 ID”的映射。 */
export function collectArchivedImageMap(manager: SessionManager): Map<string, string> {
  const archived = new Map<string, string>();
  for (const entry of manager.getEntries()) {
    if (entry.type !== 'custom' || entry.customType !== imageArchivedEntryType) continue;
    const data = entry.data as { attachmentId?: unknown; entryId?: unknown } | undefined;
    if (typeof data?.attachmentId === 'string' && typeof data.entryId === 'string') {
      archived.set(data.attachmentId, data.entryId);
    }
  }
  return archived;
}

/** 只投影界面需要的消息内容，不跨桥接复制 SDK、模型配置或媒体原件。 */
export function messageView(
  message: SdkMessage,
  target?: ToolTargetLookup,
  archivedImages?: ReadonlyMap<string, string>
): ChatMessage {
  const view: ChatMessage = { role: message.role, text: '', thinking: '', tools: [] };
  if ('toolName' in message) {
    view.toolName = message.toolName;
    view.toolCallId = message.toolCallId;
    view.toolInfo = toolResultInfo(message.details, archivedImages);
    if (message.nestedCalls) {
      view.nestedTools = message.nestedCalls.calls.map(call => ({
        id: call.id,
        name: call.name,
        input: call.arguments,
        status: call.status,
        error: nestedToolError(call.error),
        info: target?.(call.arguments, call.name)
      }));
      view.nestedToolsComplete = message.nestedCalls.complete;
    }
  }
  if ('isError' in message) view.error = message.isError;
  if (message.role === 'assistant' && 'stopReason' in message) {
    if (message.stopReason === 'error') {
      view.error = true;
      view.errorMessage =
        typeof message.errorMessage === 'string' && message.errorMessage.trim()
          ? message.errorMessage
          : '模型请求未完成';
    } else if (message.stopReason === 'aborted') {
      view.aborted = true;
    }
  }
  if (message.role === 'custom' && message.customType === reviewResultsMessageType) {
    const { count, outcomes, resultIds } = message.details as {
      count: number;
      outcomes: string[];
      resultIds: string[];
    };
    view.role = 'reviewResults';
    view.text = `作者已处理 ${count} 处修改`;
    view.outcomes = outcomes.map((text, index) => ({ id: resultIds[index], text }));
    return view;
  }
  if (message.role === 'compactionSummary') {
    view.text = message.summary;
    return view;
  }
  if (!('content' in message)) return view;
  if (typeof message.content === 'string') {
    applyUserText(view, message.content);
    return view;
  }
  let text = '';
  for (const block of message.content) {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'thinking') view.thinking += block.thinking;
    else if (block.type === 'toolCall')
      view.tools.push({
        id: block.id,
        name: block.name,
        input: block.arguments,
        info: target?.(block.arguments, block.name)
      });
    else if (block.type === 'image') {
      // generate_image 的结果由专用卡片基于 attachmentId 展示，不再追加降级占位文本。
      if (!view.toolInfo?.generatedImages?.length) {
        text += '\n[图片内容；当前会话界面尚不提供附件预览]\n';
      }
    }
  }
  applyUserText(view, text);
  return view;
}

/**
 * 按当前分支的记录顺序列出全部消息：压缩前的对话保留显示，已不在模型上下文中的标记 compacted；
 * 压缩总结出现在它被记录的位置。模型实际收到的内容仍由 pi 决定。
 */
export function transcriptView(
  manager: SessionManager,
  target?: ToolTargetLookup,
  options?: { running?: boolean }
): ChatMessage[] {
  const branch = manager.getBranch();
  const branchIds = new Set(branch.map(entry => entry.id));
  const branches = branchMap(manager, branchIds);
  const archivedImages = collectArchivedImageMap(manager);
  const inContext = new Set(manager.buildContextEntries().map(entry => entry.id));
  const omittedIds = new Set<string>();
  for (const entry of branch) {
    if (entry.type !== 'context_edit') continue;
    if (entry.replacement === null) omittedIds.add(entry.targetId);
    else omittedIds.delete(entry.targetId);
  }
  return branch.flatMap((entry, index) => {
    const omitted = omittedIds.has(entry.id);
    if (omitted) {
      const superseded =
        options?.running === true ||
        branch
          .slice(index + 1)
          .some(later => !omittedIds.has(later.id) && (later.type === 'message' || later.type === 'compaction'));
      if (superseded) return [];
    }
    return sessionEntryToContextMessages(entry)
      .filter(message => message.role !== 'system')
      .map(message => {
        const view = messageView(message, target, archivedImages);
        view.entryId = entry.id;
        const branchInfo = branches.get(entry.id);
        if (branchInfo) view.branch = branchInfo;
        if (omitted) {
          if (view.role === 'assistant') {
            view.aborted = true;
            delete view.error;
            delete view.errorMessage;
          }
        } else if (!inContext.has(entry.id)) {
          view.compacted = true;
        }
        return view;
      });
  });
}

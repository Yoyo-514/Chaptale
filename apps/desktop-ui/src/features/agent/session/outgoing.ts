import type {
  ChatAttachment,
  ChatEntryReference,
  EditorContext,
  MessageAttachmentInput,
  QueuedDelivery,
  SessionView
} from '@chaptale/agent-host/protocol';

/**
 * 已发出、宿主尚未写入会话的作者消息。空闲发送以作者消息数达到 expectUsers 视为送达；
 * 运行中排队发送在请求飞行期间显示，宿主接收入队后交由 session.queued 展示，拒收时保留错误供重试。
 */
export interface OutgoingMessage {
  key: string;
  text: string;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: ChatAttachment[];
  /** 仅用于发送中/重试前展示缩略图，键为附件 id。 */
  attachmentPreviews?: Record<string, string>;
  /** 失败重试时重新提交的纯附件输入。 */
  attachmentInputs?: MessageAttachmentInput[];
  /** 需要在此待发消息送达、移除或销毁时释放的 ObjectURL。 */
  ownedPreviewUrls?: string[];
  delivery?: QueuedDelivery;
  queuedInflight?: boolean;
  expectUsers: number;
  error?: string;
}

export interface OutgoingMessagePayload {
  text: string;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: ChatAttachment[];
  attachmentPreviews?: Record<string, string>;
  attachmentInputs?: MessageAttachmentInput[];
  ownedPreviewUrls?: string[];
  delivery?: QueuedDelivery;
}

export function releaseOutgoingPreviews(items: readonly OutgoingMessage[]) {
  for (const item of items) {
    for (const url of item.ownedPreviewUrls ?? []) URL.revokeObjectURL(url);
  }
}

function userCount(session: SessionView) {
  return session.messages.filter(item => item.role === 'user').length;
}

/** 尚未送达或发送失败的消息。 */
export function unsentMessages(session: SessionView, list: readonly OutgoingMessage[] = []) {
  const users = userCount(session);
  return list.filter(item => item.error || item.queuedInflight || (!item.delivery && users < item.expectUsers));
}

/** 清理已送达的待发消息并释放它们持有的临时预览 ObjectURL。 */
export function pruneOutgoingMessages(session: SessionView, list: readonly OutgoingMessage[] = []): OutgoingMessage[] {
  const kept = unsentMessages(session, list);
  if (kept.length !== list.length) {
    const keptKeys = new Set(kept.map(item => item.key));
    releaseOutgoingPreviews(list.filter(item => !keptKeys.has(item.key)));
  }
  return kept;
}

/** 追加一条待送达消息，送达条件排在仍在等待的消息之后。 */
export function enqueueMessage(
  session: SessionView,
  list: readonly OutgoingMessage[],
  payload: OutgoingMessagePayload
) {
  const unsent = pruneOutgoingMessages(session, list);
  const waiting = unsent.filter(item => !item.error && !item.delivery).length;
  const message: OutgoingMessage = {
    key: crypto.randomUUID(),
    text: payload.text,
    editorContext: payload.editorContext,
    ...(payload.references?.length && { references: payload.references }),
    ...(payload.attachments?.length && { attachments: payload.attachments }),
    ...(payload.attachmentPreviews && { attachmentPreviews: payload.attachmentPreviews }),
    ...(payload.attachmentInputs?.length && { attachmentInputs: payload.attachmentInputs }),
    ...(payload.ownedPreviewUrls?.length && { ownedPreviewUrls: payload.ownedPreviewUrls }),
    ...(payload.delivery && { delivery: payload.delivery, queuedInflight: true }),
    expectUsers: userCount(session) + waiting + 1
  };
  return { message, list: [...unsent, message] };
}

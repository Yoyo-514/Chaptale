/** 会话中用户附件的持久化标记。模型输入和作品包核对都只解析消息开头的上下文块。 */
export const attachmentsBlockPrefix = '<attachments>\n';
export const attachmentsBlockSuffix = '\n</attachments>\n\n';

const leadingContextBlocks = [
  ['<editor_context>\n', '\n</editor_context>\n\n'],
  ['<referenced_entries>\n', '\n</referenced_entries>\n\n']
] as const;

export function locateAttachmentsBlock<T>(raw: string): { start: number; end: number; attachments: T[] } | null {
  let cursor = 0;
  for (const [prefix, suffix] of leadingContextBlocks) {
    if (!raw.startsWith(prefix, cursor)) continue;
    const end = raw.indexOf(suffix, cursor + prefix.length);
    if (end === -1) return null;
    cursor = end + suffix.length;
  }
  if (!raw.startsWith(attachmentsBlockPrefix, cursor)) return null;
  const end = raw.indexOf(attachmentsBlockSuffix, cursor + attachmentsBlockPrefix.length);
  if (end === -1) return null;
  const block = raw.slice(cursor + attachmentsBlockPrefix.length, end);
  const commentEnd = block.indexOf('-->\n');
  if (!block.startsWith('<!--') || commentEnd === -1) return null;
  try {
    const parsed = JSON.parse(block.slice(4, commentEnd)) as T[];
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return { start: cursor, end: end + attachmentsBlockSuffix.length, attachments: parsed };
  } catch {
    return null;
  }
}

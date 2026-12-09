import { parseSkillBlock, type Skill } from '@earendil-works/pi-coding-agent';
import { readFile } from 'node:fs/promises';

import {
  attachmentsBlockPrefix,
  attachmentsBlockSuffix,
  formatAttachmentsBlock,
  serializePromptCommentJson
} from '../attachments/index.ts';
import type { ChatAttachment, ChatEntryReference, EditorContext, SkillInvocationView } from '../protocol/index.ts';

const commandPrefix = '/skill:';

const editorPrefix = '<editor_context>\n';
const editorSuffix = '\n</editor_context>\n\n';
const referencesPrefix = '<referenced_entries>\n';
const referencesSuffix = '\n</referenced_entries>\n\n';

function unwrapTagBlock<T>(raw: string, prefix: string, suffix: string): { rest: string; payload?: T } {
  if (!raw.startsWith(prefix)) return { rest: raw };
  const end = raw.indexOf(suffix, prefix.length);
  if (end === -1) return { rest: raw };
  const block = raw.slice(prefix.length, end);
  const commentEnd = block.indexOf('-->\n');
  if (!block.startsWith('<!--') || commentEnd === -1) return { rest: raw };
  const payload = JSON.parse(block.slice(4, commentEnd)) as T;
  return { rest: raw.slice(end + suffix.length), payload };
}

/** 将当前打开标签定位与框选原文作为前缀拼入发给 pi 的原生用户消息；展示时无损拆分回原文与选区。 */
function formatEditorContextBlock(context: EditorContext, sessionWorkId: string | null): string {
  const kind = context.section === 'resource' ? '资料' : '文稿';
  const work = sessionWorkId === context.workId ? '' : `，workId: ${context.workId}`;
  const header = `当前打开：${kind}《${context.title}》（entryId: ${context.entryId}${work}）`;
  const selection = context.selection ? `\n选中原文：\n${context.selection}` : '';
  return `${editorPrefix}<!--${serializePromptCommentJson(context)}-->\n${header}${selection}${editorSuffix}`;
}

/** 格式化 @ 引用的作品条目清单，由 Agent 按需调用 work_read / work_ls 读取。 */
function formatReferencesBlock(references: readonly ChatEntryReference[], sessionWorkId: string | null): string {
  const lines = references.map(ref => {
    const section = ref.section === 'resource' ? '资料' : '文稿';
    const work = sessionWorkId === ref.workId ? '' : `，workId: ${ref.workId}`;
    if (ref.kind === 'directory') {
      return `- ${section}目录《${ref.title}》（entryId: ${ref.entryId}${work}；目录，可用 work_ls 查看子条目）`;
    }
    if (ref.kind === 'file') {
      return `- ${section}文件《${ref.title}》（entryId: ${ref.entryId}${work}；图片可用 work_read 查看，其他文件可用 work_ls 获取路径后用 read 读取）`;
    }
    return `- ${section}《${ref.title}》（entryId: ${ref.entryId}${work}；可用 work_read 读取正文）`;
  });
  return `${referencesPrefix}<!--${serializePromptCommentJson(references)}-->\n作者引用的作品条目：\n${lines.join('\n')}${referencesSuffix}`;
}

function stripYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/gu, '\n');
  if (!normalized.startsWith('---\n')) return normalized;
  const end = normalized.indexOf('\n---\n', 4);
  if (end === -1) {
    return normalized.endsWith('\n---') ? '' : normalized;
  }
  return normalized.slice(end + 5);
}

export interface EncodeUserPromptOptions {
  references?: readonly ChatEntryReference[];
  attachments?: readonly ChatAttachment[];
}

/**
 * 展开作者输入的 `/skill:<name> [args]`（仅对当前会话已启用技能生效），再包裹可选的
 * `<editor_context>`、`<referenced_entries>` 与 `<attachments>` 区块。
 * 统一使用 LF 换行并与 pi 原生 `parseSkillBlock` 格式严格对齐。
 */
export async function encodeUserPrompt(
  text: string,
  context: EditorContext | undefined,
  sessionWorkId: string | null,
  enabledSkills: readonly Skill[],
  options?: EncodeUserPromptOptions
): Promise<string> {
  let bodyText = text;
  if (text.startsWith(commandPrefix)) {
    const spaceIndex = text.indexOf(' ');
    const skillName =
      spaceIndex === -1 ? text.slice(commandPrefix.length) : text.slice(commandPrefix.length, spaceIndex);
    const args = spaceIndex === -1 ? '' : text.slice(spaceIndex + 1).trim();
    const skill = enabledSkills.find(item => item.name === skillName);
    if (skill) {
      const content = await readFile(skill.filePath, 'utf8');
      const body = stripYamlFrontmatter(content).trim();
      const baseDir = skill.baseDir.replace(/\\/gu, '/');
      const filePath = skill.filePath.replace(/\\/gu, '/');
      const block = `<skill name="${skill.name}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
      bodyText = args ? `${block}\n\n${args}` : block;
    }
  }
  const blocks: string[] = [];
  if (context) blocks.push(formatEditorContextBlock(context, sessionWorkId));
  if (options?.references?.length) blocks.push(formatReferencesBlock(options.references, sessionWorkId));
  if (options?.attachments?.length) blocks.push(formatAttachmentsBlock(options.attachments));
  return `${blocks.join('')}${bodyText}`;
}

/** 逆向拆分 `<editor_context>`、`<referenced_entries>`、`<attachments>` 与 `<skill ...>` 块，供气泡、搜索与撤回无损还原。 */
export function decodeUserPrompt(raw: string): {
  text: string;
  editorContext?: EditorContext;
  references?: ChatEntryReference[];
  attachments?: ChatAttachment[];
  skill?: SkillInvocationView;
} {
  const afterEditor = unwrapTagBlock<EditorContext>(raw, editorPrefix, editorSuffix);
  const afterRefs = unwrapTagBlock<ChatEntryReference[]>(afterEditor.rest, referencesPrefix, referencesSuffix);
  const afterAttachments = unwrapTagBlock<ChatAttachment[]>(
    afterRefs.rest,
    attachmentsBlockPrefix,
    attachmentsBlockSuffix
  );
  const parsed = parseSkillBlock(afterAttachments.rest);
  return {
    text: parsed ? (parsed.userMessage ?? '') : afterAttachments.rest,
    ...(afterEditor.payload && { editorContext: afterEditor.payload }),
    ...(afterRefs.payload?.length && { references: afterRefs.payload }),
    ...(afterAttachments.payload?.length && { attachments: afterAttachments.payload }),
    ...(parsed && { skill: { name: parsed.name } })
  };
}

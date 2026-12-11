import { generateImageToolName } from '@chaptale/agent-host/protocol';

import { formatGenerationMetaTags } from '../images/constants';
import type { ToolActivity } from '../transcript';
import { editDetail, entryChangeDetail, entryListDetail, grepDetail, readDetail, writeDetail } from './entries';
import { searchDetail } from './search';
import { asRecord, extractEdits } from './shared';
import { recordListDetail, recordWriteDetail, relationListDetail, relationWriteDetail } from './story';
import type { EntryLookup, ParsedToolDetail, ToolDetailContent, WorkToolCall } from './types';

export type { EntryLookup, ParsedToolDetail, ResolvedEntryInfo, ToolDetailEdit, ToolDetailItem } from './types';

function formatRawOutput(text: string | undefined): {
  parsedOk?: boolean;
  value?: unknown;
  errorMsg?: string;
  pretty?: string;
} {
  if (!text) return {};
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const pretty = JSON.stringify(parsed, null, 2);
      const rec = asRecord(parsed);
      if (rec && typeof rec.ok === 'boolean') {
        if (rec.ok) return { parsedOk: true, value: rec.value, pretty };
        const err = asRecord(rec.error);
        return {
          parsedOk: false,
          errorMsg: typeof err?.message === 'string' ? err.message : text,
          pretty
        };
      }
      return { pretty };
    } catch {
      return { pretty: text };
    }
  }
  return { pretty: text };
}

/** pi codemode 成功回执的头部，其后是脚本输出。 */
const codemodeHeaderPattern = /^Script completed\nWall time (\d+(?:\.\d+)?) seconds\nOutput:\n([\s\S]*)$/;

/** codemode：脚本耗时与输出。 */
function codemodeDetail(text: string): ToolDetailContent {
  const matched = codemodeHeaderPattern.exec(text);
  if (!matched) return { meta: [], ...(text ? { body: text } : {}) };
  const output = matched[2]!.trimEnd();
  return { meta: [`耗时 ${matched[1]} 秒`], ...(output ? { body: output } : { emptyText: '脚本已完成，无返回文本' }) };
}

const workTools = new Map<string, (call: WorkToolCall) => ToolDetailContent>([
  ['work_read', readDetail],
  ['work_write', writeDetail],
  ['work_edit', editDetail],
  ['work_ls', entryListDetail],
  ['work_find', entryListDetail],
  ['work_search', searchDetail],
  ['work_grep', grepDetail],
  ['work_mkdir', entryChangeDetail],
  ['work_mv', entryChangeDetail],
  ['work_rm', entryChangeDetail],
  ['work_record_ls', recordListDetail],
  ['work_record_write', recordWriteDetail],
  ['work_relation_ls', relationListDetail],
  ['work_relation_write', relationWriteDetail]
]);

/** generate_image：整理模型、参数与生成文件摘要，正图预览直接显示在对话结果卡片中。 */
function generateImageDetail(tool: ToolActivity, input: Record<string, unknown> | undefined): ToolDetailContent {
  const generated = tool.info?.generatedImages ?? [];
  const first = generated[0]?.generation;
  const meta = first ? formatGenerationMetaTags(first) : [];
  if (generated.length > 0) meta.unshift(`共 ${generated.length} 张`);
  const prompt = first?.prompt ?? (typeof input?.prompt === 'string' ? input.prompt.trim() : '');
  const items = generated.map(image => ({
    key: image.attachmentId,
    label: image.fileName,
    meta: image.archivedEntryId ? '已保存至资料树' : undefined
  }));
  return {
    meta,
    ...(items.length ? { items } : {}),
    ...(prompt ? { body: prompt } : {})
  };
}

/** 把工具参数与返回文本解析为创作者可读的结构化摘要，原始 JSON 单独归档供按需展开。 */
export function parseToolDetail(tool: ToolActivity, lookup?: EntryLookup): ParsedToolDetail {
  const input = asRecord(tool.input);
  const rawInput =
    tool.input !== undefined && (!input || Object.keys(input).length > 0)
      ? JSON.stringify(tool.input, null, 2)
      : undefined;
  const { parsedOk, value, errorMsg, pretty: rawOutput } = formatRawOutput(tool.result?.text);
  const raw = { hasRaw: Boolean(rawInput || rawOutput), rawInput, rawOutput };

  if (tool.result?.error || parsedOk === false) {
    const error = errorMsg ?? tool.info?.error ?? (tool.result?.text || '调用未成功');
    const edits = extractEdits(input);
    return { meta: [], error, ...(edits && { edits }), ...raw };
  }

  if (tool.name === 'codemode') return { ...codemodeDetail(tool.result?.text ?? ''), ...raw };
  if (tool.name === generateImageToolName) return { ...generateImageDetail(tool, input), ...raw };

  // 非 CreationResult JSON（例如原生 read / ls / find / grep / tool_search 或纯文本回执）
  if (parsedOk === undefined && !tool.name.startsWith('work_')) {
    const edits = extractEdits(input);
    const body = tool.result?.text || undefined;
    return { meta: [], ...(edits && { edits }), ...(body && { body }), ...raw };
  }

  const content = workTools.get(tool.name)?.({ tool, input, value, structured: parsedOk === true, lookup });
  return { ...(content ?? { meta: [] }), ...raw };
}

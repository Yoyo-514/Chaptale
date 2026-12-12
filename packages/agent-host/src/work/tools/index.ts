import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

import type { CreationApplication } from '@chaptale/creation/application';

import type { EditMode } from '../../protocol/index.ts';
import type { HostRetrievalService } from '../../retrieval/service.ts';
import { entryTools } from './entries.ts';
import { recordTools } from './records.ts';
import { relationTools } from './relations.ts';
import { workToolKit } from './shared.ts';

const readOnDemand = {
  work_find: '按名称查条目',
  work_record_ls: '查事件',
  work_relation_ls: '查关系'
};
const writeOnDemand = {
  work_mkdir: '建目录',
  work_mv: '移动或改名',
  work_rm: '移入回收站',
  work_record_write: '维护事件',
  work_relation_write: '维护关系'
};
export const workWriteToolNames = new Set(['work_edit', 'work_write', ...Object.keys(writeOnDemand)]);
export const workToolNames = new Set([
  'work_ls',
  'work_read',
  'work_grep',
  'work_search',
  ...Object.keys(readOnDemand),
  ...workWriteToolNames
]);

function directory(tools: Record<string, string>): string {
  return Object.entries(tools)
    .map(([name, usage]) => `${name} ${usage}`)
    .join('；');
}

export const workToolsPrompt = [
  '章节、资料、目录、事件和关系用 work_* 访问。文件工具用于附件、外部文件和技能资源。',
  '跨章核对、批量检索资料，或串联新建资料与写入事件和关系时，优先用 codemode 一次完成；单步读写直接调用对应工具。',
  '按需工具先用 tool_search 搜索工具名，例如 tool_search({"query":"work_find"})，加载后按声明调用。codemode 脚本中可直接调用这些工具。',
  `${directory(readOnDemand)}；ls、find、grep 浏览目录、找文件、搜文件内容。`
].join('\n');

const writeDirectory = `按需写入工具：${directory(writeOnDemand)}。\n`;
export const workModePrompt: Record<EditMode, string> = {
  discuss: '讨论模式：可以查阅作品、讨论和在对话中试写。修改作品需切换到审阅或直接修改模式。',
  review:
    writeDirectory +
    '审阅模式：写入先成为本会话的待接受修改，可在候选上继续写。作者保存过的候选须重新读取，按最新版本补改。',
  direct: writeDirectory + '直接修改模式：写入会直接更新正式作品。'
};

/** 作品工具只转换公共参数；身份、内容与候选规则由宿主和 creation 持有。 */
export function createWorkTools(
  application: CreationApplication,
  retrieval: HostRetrievalService,
  mode: (sessionId: string) => EditMode
): ToolDefinition[] {
  const kit = workToolKit(application, retrieval, mode);
  const tools = [...entryTools(kit), ...recordTools(kit), ...relationTools(kit)];
  for (const tool of tools) {
    if (Object.hasOwn(readOnDemand, tool.name) || Object.hasOwn(writeOnDemand, tool.name)) tool.exposure = 'deferred';
  }
  return tools;
}

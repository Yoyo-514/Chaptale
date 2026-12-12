/** 讨论禁止写入作品；审阅生成待接受修改；直接修改保存正式修订。 */
export const editModes = ['discuss', 'review', 'direct'] as const;

export type EditMode = (typeof editModes)[number];

/** 一套 Agent 指令由有序条目组成；启用的条目按顺序放在请求最前面。 */
export interface InstructionEntry {
  name: string;
  role: 'system' | 'user' | 'assistant';
  text: string;
  enabled: boolean;
}

export type AgentInstructions = InstructionEntry[];

export type InstructionPreset = 'writer' | 'editor';

/** 字符串只指作者保存的命名指令；省略选择时使用创作搭档。 */
export type InstructionSelection = string | { preset: 'editor' };

export interface NamedInstructions {
  name: string;
  entries: AgentInstructions;
}

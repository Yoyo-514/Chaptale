import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

import { builtinEditorInstructions } from '../instructions/builtin.ts';
import {
  normalizeInstructions,
  normalizeMode,
  normalizePreset,
  type SessionInstructions
} from '../instructions/instructions.ts';
import {
  normalizeToolPermission,
  permissionsFor,
  samePermission,
  type ToolPermissionDraft,
  withoutPermissions
} from '../permissions/rules.ts';
import type {
  AgentInstructions,
  EditMode,
  HostSettings,
  InstructionPreset,
  InstructionSelection,
  ModelRef,
  NamedInstructions,
  ToolPermission
} from '../protocol/index.ts';

/**
 * 设置文件内容；defaultInstructions 为 null 表示作者尚未设置，新会话使用应用内置指令。
 * lastModel 为作者最近一次选择的模型，新会话沿用；尚未选择过时为 null。
 */
interface AppSettings {
  defaultInstructions: AgentInstructions | null;
  editorInstructions: AgentInstructions | null;
  lastEditorModel: ModelRef | null;
  namedInstructions: NamedInstructions[];
  defaultMode: EditMode;
  lastModel: ModelRef | null;
  toolPermissions: ToolPermission[];
  disabledGlobalSkills: string[];
}

const initialSettings: AppSettings = {
  defaultInstructions: null,
  editorInstructions: null,
  lastEditorModel: null,
  namedInstructions: [],
  defaultMode: 'review',
  lastModel: null,
  toolPermissions: [],
  disabledGlobalSkills: []
};

function normalizeModel(value: ModelRef): ModelRef {
  if (typeof value.provider !== 'string' || !value.provider || typeof value.id !== 'string' || !value.id)
    throw new Error('模型需要供应商与 ID');
  return { provider: value.provider, id: value.id };
}

function normalizeNamed(value: NamedInstructions): NamedInstructions {
  if (typeof value.name !== 'string' || !value.name.trim()) throw new Error('命名指令需要名称');
  return { name: value.name, entries: normalizeInstructions(value.entries) };
}

function parseSettings(value: AppSettings): AppSettings {
  // 早期设置只有创作搭档；专业编辑使用内置值，尚未选择过模型。
  const { editorInstructions = null, lastEditorModel = null } = value;
  const namedInstructions = value.namedInstructions.map(normalizeNamed);
  if (new Set(namedInstructions.map(item => item.name)).size !== namedInstructions.length) {
    throw new Error('命名指令名称重复');
  }
  const toolPermissions = value.toolPermissions ? value.toolPermissions.map(normalizeToolPermission) : [];
  if (new Set(toolPermissions.map(item => item.id)).size !== toolPermissions.length) {
    throw new Error('工具授权 ID 重复');
  }
  const disabledGlobalSkills = Array.isArray(value.disabledGlobalSkills)
    ? [
        ...new Set(
          value.disabledGlobalSkills.map(name => {
            if (typeof name !== 'string' || !name.trim()) throw new Error('停用技能名称无效');
            return name.trim();
          })
        )
      ].sort((a, b) => a.localeCompare(b))
    : [];
  return {
    defaultInstructions: value.defaultInstructions === null ? null : normalizeInstructions(value.defaultInstructions),
    editorInstructions: editorInstructions === null ? null : normalizeInstructions(editorInstructions),
    lastEditorModel: lastEditorModel === null ? null : normalizeModel(lastEditorModel),
    namedInstructions,
    defaultMode: normalizeMode(value.defaultMode),
    // 早于对应字段写入的设置文件保留为空。
    lastModel: value.lastModel ? normalizeModel(value.lastModel) : null,
    toolPermissions,
    disabledGlobalSkills
  };
}

/** 文件不存在时使用初始设置；内容损坏时拒绝装配，不覆盖原文件。 */
async function loadSettings(file: string): Promise<AppSettings> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return structuredClone(initialSettings);
    throw error;
  }
  try {
    return parseSettings(JSON.parse(text) as AppSettings);
  } catch {
    // 解析错误可能回显设置内容，不附加原始错误。
    // oxlint-disable-next-line eslint/preserve-caught-error
    throw new Error('应用设置文件损坏，原文件未被修改');
  }
}

/**
 * 应用数据目录下的本机设置：全局默认指令、命名指令、默认模式与本机工具放行规则。
 * 不进作品备份，不复用 pi 的 SettingsManager；每次修改先写入文件，成功后才更新内存。
 */
export class AppSettingsStore {
  private readonly file: string;
  private readonly builtin: AgentInstructions;
  private value: AppSettings;
  private queue: Promise<void> = Promise.resolve();

  private constructor(file: string, builtin: AgentInstructions, value: AppSettings) {
    this.file = file;
    this.builtin = builtin;
    this.value = value;
  }

  static async open(file: string, builtin: AgentInstructions): Promise<AppSettingsStore> {
    return new AppSettingsStore(file, builtin, await loadSettings(file));
  }

  view(): HostSettings {
    return {
      defaultInstructions: this.value.defaultInstructions ?? this.builtin,
      editorInstructions: this.value.editorInstructions ?? builtinEditorInstructions,
      lastEditorModel: this.value.lastEditorModel,
      namedInstructions: this.value.namedInstructions,
      defaultMode: this.value.defaultMode,
      lastModel: this.value.lastModel,
      toolPermissions: this.value.toolPermissions
    };
  }

  get disabledGlobalSkills(): readonly string[] {
    return this.value.disabledGlobalSkills;
  }

  setGlobalSkillEnabled(name: string, enabled: boolean): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed) return Promise.reject(new Error('技能名称不能为空'));
    return this.update(current => {
      const set = new Set(current.disabledGlobalSkills);
      const changed = enabled ? set.delete(trimmed) : !set.has(trimmed) && Boolean(set.add(trimmed));
      if (!changed) return { result: false };
      return {
        next: { ...current, disabledGlobalSkills: [...set].sort((a, b) => a.localeCompare(b)) },
        result: true
      };
    });
  }

  /** 预设身份与可编辑的指令正文分开，命名指令沿用创作模型。 */
  instructionsFor(selection?: InstructionSelection): SessionInstructions {
    if (typeof selection === 'string') {
      const named = this.value.namedInstructions.find(item => item.name === selection);
      if (!named) throw new Error('命名指令不存在');
      return { entries: structuredClone(named.entries), preset: 'writer' };
    }
    if (selection === undefined) return { entries: structuredClone(this.view().defaultInstructions), preset: 'writer' };
    if (selection.preset !== 'editor') throw new Error('指令预设无效');
    return { entries: structuredClone(this.view().editorInstructions), preset: 'editor' };
  }

  get defaultMode(): EditMode {
    return this.value.defaultMode;
  }

  permissionsFor(sessionId: string, workId: string | null): ToolPermission[] {
    return permissionsFor(this.value.toolPermissions, sessionId, workId);
  }

  setDefaultInstructions(entries: AgentInstructions | null, preset: InstructionPreset = 'writer'): Promise<void> {
    const key = normalizePreset(preset) === 'editor' ? 'editorInstructions' : 'defaultInstructions';
    const normalized = entries === null ? null : normalizeInstructions(entries);
    return this.update(current => ({
      next: { ...current, [key]: normalized },
      result: undefined
    }));
  }

  /** 同名时原位覆盖，否则追加到末尾。 */
  saveNamed(value: NamedInstructions): Promise<void> {
    const named = normalizeNamed(value);
    return this.update(current => {
      const list = current.namedInstructions;
      const namedInstructions = list.some(item => item.name === named.name)
        ? list.map(item => (item.name === named.name ? named : item))
        : [...list, named];
      return { next: { ...current, namedInstructions }, result: undefined };
    });
  }

  deleteNamed(name: string): Promise<void> {
    return this.update(current => {
      const list = current.namedInstructions;
      if (!list.some(item => item.name === name)) throw new Error('命名指令不存在');
      return { next: { ...current, namedInstructions: list.filter(item => item.name !== name) }, result: undefined };
    });
  }

  setDefaultMode(mode: EditMode): Promise<void> {
    const normalized = normalizeMode(mode);
    return this.update(current => ({
      next: { ...current, defaultMode: normalized },
      result: undefined
    }));
  }

  /** 与已记录的模型相同时不写文件。 */
  setLastModel(model: ModelRef, preset: InstructionPreset): Promise<boolean> {
    const next = normalizeModel(model);
    const key = preset === 'editor' ? 'lastEditorModel' : 'lastModel';
    return this.update(current => {
      const last = current[key];
      if (last?.provider === next.provider && last.id === next.id) return { result: false };
      return { next: { ...current, [key]: next }, result: true };
    });
  }

  /** 已有相同规则或请求在提交前取消时不新增。 */
  addToolPermission(draft: ToolPermissionDraft, isPending?: () => boolean): Promise<boolean> {
    const normalized = normalizeToolPermission({ id: randomUUID(), ...draft });
    return this.enqueue(async current => {
      if (current.toolPermissions.some(item => samePermission(item, normalized))) return false;
      return this.commit({ ...current, toolPermissions: [...current.toolPermissions, normalized] }, isPending);
    });
  }

  revokeToolPermission(id: string): Promise<void> {
    return this.update(current => {
      const list = current.toolPermissions;
      if (!list.some(item => item.id === id)) throw new Error('授权规则不存在');
      return { next: { ...current, toolPermissions: list.filter(item => item.id !== id) }, result: undefined };
    });
  }

  /** 删除会话时清掉它们的规则。 */
  clearSessionPermissions(sessionIds: Iterable<string>): Promise<boolean> {
    const ids = new Set(sessionIds);
    return this.update(current => this.replacePermissions(current, withoutPermissions(current.toolPermissions, ids)));
  }

  /** 永久清空作品时清掉作品规则和它名下会话的规则。 */
  clearWorkPermissions(workId: string, sessionIds: Iterable<string> = []): Promise<boolean> {
    const ids = new Set(sessionIds);
    return this.update(current =>
      this.replacePermissions(current, withoutPermissions(current.toolPermissions, ids, workId))
    );
  }

  /** 没有规则被去掉时不写文件。 */
  private replacePermissions(current: AppSettings, next: ToolPermission[]): { next?: AppSettings; result: boolean } {
    if (next.length === current.toolPermissions.length) return { result: false };
    return { next: { ...current, toolPermissions: next }, result: true };
  }

  /** 串行执行“基于最新值计算 → 原子落盘 → 更新内存”，避免并发修改互相覆盖。 */
  private update<T>(mutate: (current: AppSettings) => { next?: AppSettings; result: T }): Promise<T> {
    return this.enqueue(async current => {
      const { next, result } = mutate(current);
      if (next !== undefined) await this.commit(next);
      return result;
    });
  }

  private enqueue<T>(run: (current: AppSettings) => Promise<T>): Promise<T> {
    const operation = this.queue.then(() => run(this.value));
    this.queue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  /** 先写独立临时文件再替换，中断时保留上一次完整设置。 */
  private async commit(next: AppSettings, isPending?: () => boolean): Promise<boolean> {
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      if (isPending) {
        if (!isPending()) {
          await rm(temporary);
          return false;
        }
        // 仅授权提交用同步替换，最后一次检查到正式文件生效之间不让取消事件插入。
        renameSync(temporary, this.file);
      } else {
        await rename(temporary, this.file);
      }
      this.value = next;
      return true;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

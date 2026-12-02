import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const workDisabledFileName = '.disabled.json';
const fileQueues = new Map<string, Promise<void>>();

function queueKey(workSkillsRoot: string): string {
  const full = resolve(workSkillsRoot, workDisabledFileName);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/** 按配置文件串行执行读写替换，避免并发开关技能互相覆盖。 */
function serializeWorkSkillWrite<T>(workSkillsRoot: string, task: () => Promise<T>): Promise<T> {
  const key = queueKey(workSkillsRoot);
  const previous = fileQueues.get(key) ?? Promise.resolve();
  const operation = previous.then(task, task);
  const settled = operation.then(
    () => undefined,
    () => undefined
  );
  fileQueues.set(key, settled);
  void settled.finally(() => {
    if (fileQueues.get(key) === settled) fileQueues.delete(key);
  });
  return operation;
}

interface WorkDisabledPayload {
  disabled: string[];
}

export function globalSkillsDir(agentDir: string): string {
  return join(agentDir, 'skills');
}

export function workSkillsDir(workFilesDir: string): string {
  return join(dirname(workFilesDir), 'skills');
}

export async function readWorkDisabledSkills(workSkillsRoot: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(workSkillsRoot, workDisabledFileName), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as WorkDisabledPayload;
    if (!Array.isArray(parsed.disabled)) throw new Error('invalid');
    return [
      ...new Set(
        parsed.disabled.map(name => {
          if (typeof name !== 'string' || !name.trim()) throw new Error('invalid');
          return name.trim();
        })
      )
    ].sort((a, b) => a.localeCompare(b));
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error
    throw new Error('作品技能配置文件损坏，原文件未被修改');
  }
}

async function writeWorkDisabledSkillsUnlocked(workSkillsRoot: string, names: readonly string[]): Promise<void> {
  await mkdir(workSkillsRoot, { recursive: true });
  const normalized = [...new Set(names.map(name => name.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const target = join(workSkillsRoot, workDisabledFileName);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ disabled: normalized }, null, 2)}\n`, 'utf8');
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function writeWorkDisabledSkills(workSkillsRoot: string, names: readonly string[]): Promise<void> {
  return serializeWorkSkillWrite(workSkillsRoot, () => writeWorkDisabledSkillsUnlocked(workSkillsRoot, names));
}

export function setWorkSkillEnabled(workSkillsRoot: string, name: string, enabled: boolean): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed) return Promise.reject(new Error('技能名称不能为空'));
  return serializeWorkSkillWrite(workSkillsRoot, async () => {
    const current = await readWorkDisabledSkills(workSkillsRoot);
    const set = new Set(current);
    const changed = enabled ? set.delete(trimmed) : !set.has(trimmed) && Boolean(set.add(trimmed));
    if (!changed) return false;
    await writeWorkDisabledSkillsUnlocked(workSkillsRoot, [...set]);
    return true;
  });
}

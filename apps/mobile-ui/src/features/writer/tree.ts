import type { Entry } from '@chaptale/creation/contracts';

export interface FlattenedEntry {
  entry: Entry;
  depth: number;
}

/** 把同分区的扁平条目按父子关系与位置还原为前序展平列表，支持按折叠目录跳过子树。 */
export function flattenEntries(
  entries: Entry[],
  section: Entry['section'],
  collapsedIds: ReadonlySet<string> = new Set()
): FlattenedEntry[] {
  const inSection = entries.filter(item => item.section === section);
  const byId = new Set(inSection.map(item => item.id));
  const children = new Map<string | null, Entry[]>();

  for (const item of inSection) {
    const key = item.parentId && byId.has(item.parentId) ? item.parentId : null;
    const list = children.get(key);
    if (list) list.push(item);
    else children.set(key, [item]);
  }

  for (const list of children.values()) {
    list.sort((a, b) => a.position - b.position);
  }

  const result: FlattenedEntry[] = [];
  const walk = (parentId: string | null, depth: number) => {
    const list = children.get(parentId);
    if (!list) return;
    for (const entry of list) {
      result.push({ entry, depth });
      if (entry.kind === 'directory' && !collapsedIds.has(entry.id)) {
        walk(entry.id, depth + 1);
      }
    }
  };

  walk(null, 0);
  return result;
}

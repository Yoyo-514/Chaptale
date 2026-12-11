import { diff3Merge } from 'node-diff3';

import type { EntrySnapshot } from '../../contracts/content.ts';
import type { EntryChange, EntryReviewView } from '../../contracts/review.ts';
import { countDocumentStats } from '../../text.ts';

/** 合并正式稿的后续修改，冲突区保留双方原文，不改写任何已保存快照。 */
export function mergeCandidate(change: EntryChange, current: EntrySnapshot | null): EntryReviewView {
  const conflicts = [...change.conflicts];
  const candidate = { ...change.candidate };
  if (change.base && current) {
    for (const field of ['title', 'format', 'parentId', 'position'] as const) {
      const original = change.base[field],
        official = current[field],
        proposed = candidate[field];
      if (official === original || official === proposed) continue;
      if (proposed === original) Object.assign(candidate, { [field]: official });
      else conflicts.push({ field, base: display(original), current: display(official), proposed: display(proposed) });
    }
    if (change.base.attributes && current.attributes && candidate.attributes) {
      const attributes = { ...candidate.attributes, cover: current.attributes.cover };
      for (const field of ['type', 'aliases', 'tags'] as const) {
        const original = display(change.base.attributes[field]),
          official = display(current.attributes[field]),
          proposed = display(attributes[field]);
        if (official === original || official === proposed) continue;
        if (proposed === original) Object.assign(attributes, { [field]: current.attributes[field] });
        else conflicts.push({ field, base: original, current: official, proposed });
      }
      candidate.attributes = attributes;
    }
    if (
      current.content !== change.base.content &&
      current.content !== candidate.content &&
      current.content !== null &&
      change.base.content !== null &&
      candidate.content !== null
    ) {
      let merged = '';
      for (const region of diff3Merge(
        current.content.split(''),
        change.base.content.split(''),
        candidate.content.split('')
      )) {
        if (region.ok) merged += region.ok.join('');
        else if (region.conflict) {
          const { a, b, o } = region.conflict;
          merged += b.join('');
          conflicts.push({ field: 'content', base: o.join(''), current: a.join(''), proposed: b.join('') });
        }
      }
      candidate.content = merged;
    }
  }
  const stats = candidate.content === null ? null : countDocumentStats(candidate.content, candidate.format);
  candidate.wordCount = stats?.words ?? 0;
  candidate.charCount = stats?.characters ?? 0;
  return { change, current, candidate, conflicts };
}
function display(value: string | number | string[] | null): string | null {
  return value === null ? null : Array.isArray(value) ? JSON.stringify(value) : String(value);
}

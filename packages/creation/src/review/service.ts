import type {
  DecidePendingInput,
  DecideReviewInput,
  ReviewItem,
  Entry,
  EntryChange,
  EntryReviewView,
  PendingChange,
  RelinkResourceInput,
  ReviewTarget,
  ReviewView,
  UpdateRecordReviewInput,
  UpdateRelationReviewInput,
  UpdateReviewInput
} from '../contracts/index.ts';
import { CommandConflictError } from '../errors.ts';
import type { CreationRepository } from '../repository.ts';
import type { CreationService } from '../service.ts';
import { draftChapters } from './draft-sources.ts';
import { EntryReview } from './entry/decisions.ts';
import { ChangeLedger, isStoryView } from './ledger.ts';
import { advanceChange, staleReason } from './pending-change.ts';
import { affectedByRemoval, storyPlacements, storySources, type Removal } from './removal.ts';
import { ReviewResults } from './results.ts';
import { StoryReview } from './story-decisions.ts';

/**
 * 审阅用例入口：本机库事务与回执、按目标分派到条目或事件与关系规则、批量决定、删除联动与中断恢复。
 * 接受先记录意图，作品库提交后再凭回执更新本机进度；恢复只补齐已有回执的进度。
 */
export class ReviewService {
  private readonly repository: CreationRepository;
  private readonly creation: CreationService;
  private readonly results: ReviewResults;
  private readonly ledger: ChangeLedger;
  private readonly entries: EntryReview;
  private readonly stories: StoryReview;

  constructor(repository: CreationRepository, creation: CreationService) {
    this.repository = repository;
    this.creation = creation;
    this.results = new ReviewResults(repository);
    this.ledger = new ChangeLedger(repository);
    this.entries = new EntryReview(repository, creation, this.ledger);
    this.stories = new StoryReview(repository, creation, this.ledger);
  }

  list(workId: string | null, sessionId: string | null): PendingChange[] {
    this.recover(workId, sessionId);
    return this.ledger.pending(workId, sessionId);
  }
  read(id: string): ReviewView {
    this.recover(this.ledger.get(id).workId);
    return this.ledger.view(this.ledger.get(id));
  }

  update(input: UpdateReviewInput): PendingChange {
    this.recover(this.ledger.get(input.changeId).workId);
    return this.creation.commit(null, input.commandId, ['updateReview', input], { kind: 'review' }, () =>
      this.entries.update(input)
    );
  }
  updateRecord(input: UpdateRecordReviewInput): PendingChange {
    this.recover(this.ledger.get(input.changeId).workId);
    return this.creation.commit(null, input.commandId, ['updateRecordReview', input], { kind: 'review' }, () =>
      this.stories.updateRecord(input)
    );
  }
  updateRelation(input: UpdateRelationReviewInput): PendingChange {
    this.recover(this.ledger.get(input.changeId).workId);
    return this.creation.commit(null, input.commandId, ['updateRelationReview', input], { kind: 'review' }, () =>
      this.stories.updateRelation(input)
    );
  }
  relink(input: RelinkResourceInput): PendingChange {
    this.recover(this.ledger.get(input.changeId).workId);
    const results = this.results.prepare(this.ledger.view(this.ledger.get(input.changeId)), {
      commandId: input.commandId,
      decision: 'reject'
    });
    const rejected = this.creation.commit(null, input.commandId, ['relinkResource', input], { kind: 'review' }, () => {
      const change = this.stories.relink(input);
      this.results.put(results);
      return change;
    });
    this.rejectTrashed(rejected.workId);
    return rejected;
  }

  /** 单项决定；被拒绝的新资料由 rejectTrashed 一并拒绝依赖它的事件与关系。 */
  decide(input: DecideReviewInput): PendingChange {
    this.recover(this.ledger.get(input.changeId).workId);
    const parameters = ['decideReview', input] as const;
    // 在写入恢复意图前校验命令身份，避免冲突命令留下阻塞后续恢复的意图。
    const existing = this.repository.library.readReceipt<PendingChange>(input.commandId, parameters);
    const change = this.ledger.get(input.changeId);
    const view = this.ledger.view(change);
    const results = this.results.prepare(view, input);
    if (input.decision === 'accept' && change.target !== 'entry' && !change.deleted)
      for (const dependency of this.ledger.pending(change.workId, change.sessionId))
        if (
          dependency.target === 'entry' &&
          dependency.base === null &&
          change.candidate.resourceIds.includes(dependency.targetId)
        )
          results.push(...this.results.prepare(this.ledger.view(dependency), input));
    if (input.decision === 'accept' && existing === undefined) {
      this.repository.work(change.workId).readReceipt(input.commandId, parameters);
      this.repository.library.putReviewIntent({ input, results });
    }
    const result = this.creation.commit(null, input.commandId, parameters, { kind: 'review' }, () => {
      const decided =
        change.target === 'entry'
          ? this.entries.decide(change, { input, parameters })
          : this.stories.decide(change, { input, parameters });
      this.results.put(results);
      if (decided.target === 'entry' && decided.status === 'rejected' && !input.range && !input.part)
        this.rejectDrafts(decided);
      return decided;
    });
    this.repository.library.clearReviewIntent(input.commandId);
    this.rejectTrashed(change.workId);
    return result;
  }

  /** 正文修改整篇被拒绝后，本会话出处仍指向它的事件与关系候选随之拒绝。 */
  private rejectDrafts(change: EntryChange): void {
    const work = this.repository.work(change.workId);
    for (const other of this.ledger.pending(change.workId, change.sessionId))
      if (other.target !== 'entry' && draftChapters(work, other).includes(change.targetId))
        this.rejectWithResult(other, 'sourceRejected', `draft:${other.id}`);
  }

  /** 撤回本会话尚未接受的候选；新建条目连同以它为父目录的新建候选，以及引用这些新资料或新章节的事件与关系候选。 */
  withdraw(change: PendingChange): PendingChange {
    const changes = this.ledger.pending(change.workId, change.sessionId);
    const withdrawn = new Set([change.targetId]);
    if (change.target === 'entry')
      for (let size = 0; size !== withdrawn.size;) {
        size = withdrawn.size;
        for (const other of changes)
          if (
            other.target === 'entry' &&
            other.candidate.parentId !== null &&
            withdrawn.has(other.candidate.parentId)
          ) {
            if (other.base !== null) throw new Error('此目录中还有本会话移入的条目，请先移出');
            withdrawn.add(other.targetId);
          }
      }
    const hit = (other: PendingChange): boolean =>
      withdrawn.has(other.targetId) ||
      (change.target === 'entry' &&
        other.target !== 'entry' &&
        (other.candidate.resourceIds.some(id => withdrawn.has(id)) ||
          storySources(other).some(source => source.kind === 'chapter' && withdrawn.has(source.chapterId)) ||
          storyPlacements(other).some(
            placement => placement.kind === 'chapter' && withdrawn.has(placement.chapterId)
          )));
    let root = change;
    for (const other of changes.filter(hit)) {
      const next = this.ledger.finish(other, { status: 'rejected' });
      if (other.id === change.id) root = next;
    }
    return root;
  }

  items(sessionId: string): ReviewItem[] {
    return this.list(null, sessionId).map(change => {
      const view = this.ledger.view(change);
      return item(view, this.results.prepare(view, { commandId: change.version, decision: 'accept' }).length);
    });
  }
  listResults(sessionId: string) {
    this.recover(null, sessionId);
    return this.results.list(sessionId);
  }
  reportResults(sessionId: string, resultIds: string[]) {
    return this.results.report(sessionId, resultIds);
  }

  /** 本会话的一部作品一次提交；回执先落作品库，本机进度失败后只补进度。 */
  decidePending(input: DecidePendingInput): { sessionId: string; count: number } {
    this.recover(input.workId);
    const parameters = ['decidePending', input] as const;
    const existing = this.repository.library.readReceipt<{ sessionId: string; count: number }>(
      input.commandId,
      parameters
    );
    const changes = this.ledger.pending(input.workId, input.sessionId);
    const views = changes.map(change => this.ledger.view(change));
    const results = views.flatMap(view => this.results.prepare(view, input));
    if (input.decision === 'accept' && existing === undefined) {
      this.repository.work(input.workId).readReceipt(input.commandId, parameters);
      this.repository.library.putReviewBatchIntent({ input, results });
    }
    const result = this.creation.commit(
      null,
      input.commandId,
      parameters,
      { kind: 'reviewBatch', sessionId: input.sessionId, workId: input.workId },
      () => {
        const targets = new Map(input.targets.map(target => [target.changeId, target]));
        if (targets.size !== changes.length || changes.some(change => !targets.has(change.id)))
          throw new Error('待审修改已变化，请刷新后处理');
        const stale = views.filter(view => staleReason(view, targets.get(view.change.id)!) !== null);
        if (stale.length) throw new Error(`以下修改已变化，请刷新后处理：${titles(stale)}`);
        if (input.decision === 'accept') {
          const conflicted = views.filter(view => view.conflicts.length > 0);
          if (conflicted.length) throw new Error(`以下修改有冲突，请先逐项处理：${titles(conflicted)}`);
          // 同一事务内先写入正文与资料，再写入事件与关系，使出处绑定本次新提交的正式修订。
          const ordered = [...views].sort(
            (a, b) => Number(isStoryView(a)) - Number(isStoryView(b)) || a.change.order - b.change.order
          );
          const work = this.repository.work(input.workId);
          this.creation.commit(input.workId, input.commandId, parameters, { kind: 'entries' }, () =>
            ordered.flatMap(view => {
              if (!isStoryView(view)) return this.entries.apply(work, view);
              this.stories.apply(work, view);
              return [];
            })
          );
          for (const change of changes) this.ledger.finishAccepted(change);
        } else {
          this.entries.assertUnreferenced(
            changes.filter((change): change is EntryChange => change.target === 'entry'),
            new Set(changes.map(change => change.id))
          );
          for (const change of changes) this.ledger.finish(change, { status: 'rejected' });
        }
        this.results.put(results);
        return { sessionId: input.sessionId, count: changes.length };
      }
    );
    this.repository.library.clearReviewBatchIntent(input.commandId);
    this.rejectTrashed(input.workId);
    return result;
  }

  /**
   * 删除提交后拒绝指向回收站内容的待审修改，包括挂在其下的新建候选，
   * 以及所引用新资料已被拒绝或撤回的事件与关系候选；恢复时再次执行即补齐。
   */
  rejectTrashed(workId: string | null, sessionId: string | null = null): void {
    const changes = this.ledger.pending(workId, sessionId);
    const removal = (owner: PendingChange): Removal => {
      const work = this.repository.work(owner.workId);
      return {
        entry: id => work.isTrashed(id),
        record: id => work.isRecordTrashed(id),
        relation: id => work.isRelationTrashed(id),
        missing: id =>
          !work.getEntry(id) &&
          !changes.some(
            other =>
              other.target === 'entry' &&
              other.sessionId === owner.sessionId &&
              other.base === null &&
              other.targetId === id
          )
      };
    };
    for (const change of affectedByRemoval(changes, removal)) {
      const work = this.repository.work(change.workId);
      const sourceDeleted =
        change.target !== 'entry' &&
        storySources(change).some(source => source.kind === 'chapter' && work.isTrashed(source.chapterId));
      this.rejectWithResult(change, sourceDeleted ? 'sourceDeleted' : 'deleted', `trash:${change.id}`);
    }
  }

  /** 删除整部作品时拒绝其全部待审修改；须在作品库事务内调用。 */
  rejectWork(workId: string): void {
    const changes = this.ledger.pending(workId, null);
    for (const change of changes)
      for (const id of change.target === 'entry' ? (change.covers ?? []) : []) {
        const covered = this.repository.library.getPendingChange(id);
        if (covered?.status === 'covered')
          this.repository.library.putPendingChange(advanceChange(covered, { status: 'rejected' }));
      }
    for (const change of changes) this.rejectWithResult(change, 'deleted', `work:${change.id}`);
  }

  /** 删除这些条目时会一并拒绝的待审修改数量。 */
  countAffected(workId: string, removedIds: ReadonlySet<string>): number {
    return affectedByRemoval(this.ledger.pending(workId, null), () => ({
      entry: id => removedIds.has(id),
      record: () => false,
      relation: () => false,
      missing: () => false
    })).length;
  }

  /** 恢复只补齐已有作品回执的进度；未提交或已识别为命令号冲突的意图清除，损坏记录照常报错。 */
  private recover(workId: string | null, sessionId: string | null = null): void {
    // 只向本次请求涉及的作品查回执。其他作品离线时，保留它们的意图和候选。
    const matches = (owner: { workId: string; sessionId: string }) =>
      (workId === null || owner.workId === workId) && (sessionId === null || owner.sessionId === sessionId);
    for (const { input, results } of this.repository.library.listReviewBatchIntents()) {
      if (!matches(input)) continue;
      const parameters = ['decidePending', input] as const;
      try {
        if (this.repository.work(input.workId).readReceipt<Entry[]>(input.commandId, parameters))
          this.creation.commit(
            null,
            input.commandId,
            parameters,
            { kind: 'reviewBatch', sessionId: input.sessionId, workId: input.workId },
            () => {
              for (const target of input.targets) this.ledger.finishAccepted(this.ledger.get(target.changeId));
              this.results.put(results);
              return { sessionId: input.sessionId, count: input.targets.length };
            }
          );
      } catch (error) {
        if (!(error instanceof CommandConflictError)) throw error;
      }
      this.repository.library.clearReviewBatchIntent(input.commandId);
    }
    for (const { input, results } of this.repository.library.listReviewIntents()) {
      const change = this.ledger.get(input.changeId);
      if (!matches(change)) continue;
      const parameters = ['decideReview', input] as const;
      try {
        if (this.repository.work(change.workId).readReceipt(input.commandId, parameters))
          this.creation.commit(null, input.commandId, parameters, { kind: 'review' }, () => {
            const recovered =
              change.target === 'entry' ? this.entries.recover(change, input) : this.stories.recover(change);
            this.results.put(results);
            return recovered;
          });
      } catch (error) {
        if (!(error instanceof CommandConflictError)) throw error;
      }
      this.repository.library.clearReviewIntent(input.commandId);
    }
    this.rejectTrashed(workId, sessionId);
  }

  private rejectWithResult(
    change: PendingChange,
    decision: 'deleted' | 'sourceDeleted' | 'sourceRejected',
    commandId: string
  ): void {
    const results = this.results.prepare(this.ledger.view(change), { commandId, decision: 'reject' }, decision);
    this.creation.commit(null, commandId, ['rejectAffected', change.id, decision], { kind: 'review' }, () => {
      const rejected = this.ledger.finish(change, { status: 'rejected' });
      this.results.put(results);
      return rejected;
    });
  }
}

function item(view: ReviewView, count: number): ReviewItem {
  const fields = {
    target: reviewTarget(view),
    count,
    workId: view.change.workId,
    targetId: view.change.targetId,
    created: view.current === null,
    deleted: view.change.deleted === true,
    conflicted: view.conflicts.length > 0
  };
  if (isStoryView(view, 'record')) return { ...fields, kind: 'record', record: view.candidate };
  if (isStoryView(view, 'relation')) return { ...fields, kind: 'relation', relation: view.candidate };
  return { ...fields, section: view.candidate.section, kind: view.candidate.kind, title: view.candidate.title };
}
/** 作者看到的版本；事件与关系没有目录位置。 */
function reviewTarget(view: ReviewView): ReviewTarget {
  const target = {
    changeId: view.change.id,
    expectedVersion: view.change.version,
    expectedRevisionId: view.current?.revisionId ?? null
  };
  if (isStoryView(view) || !view.current) return { ...target, expectedLocation: null };
  return { ...target, expectedLocation: { parentId: view.current.parentId, position: view.current.position } };
}
function titles(views: ReviewView[]): string {
  return views
    .map(view =>
      isStoryView(view, 'record')
        ? `事件“${view.candidate.text}”`
        : isStoryView(view, 'relation')
          ? `关系“${view.candidate.type}”`
          : `《${(view as EntryReviewView).candidate.title}》`
    )
    .join('、');
}

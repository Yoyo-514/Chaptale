import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';

import type { CreationAgentContext, PendingChange } from '@chaptale/creation/contracts';

import { application, target, value } from './fixtures/review.ts';

type Fixture = Awaited<ReturnType<typeof application>>;

/** 审阅模式：Agent 改写序章后，按读到的候选版本写一条出自本章的事件。 */
async function drafted() {
  const fixture = await application();
  const workId = fixture.work.id;
  const gu = value(
    fixture.app.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: null,
        section: 'resource',
        kind: 'document',
        title: '顾长风',
        format: 'txt',
        content: ''
      }
    })
  );
  const chapter = fixture.propose('将军守城。\n公主远行。\n城破。');
  const seen = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'readDocument',
      input: { workId, documentId: fixture.document.id }
    })
  );
  const written = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRecord',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id],
        text: '城破',
        source: { kind: 'chapter', chapterId: fixture.document.id, revisionId: seen.revisionId },
        placement: { kind: 'chapter', chapterId: fixture.document.id },
        storyTime: '',
        basis: '城破。'
      }
    })
  );
  if (written.kind !== 'pending') throw new Error('预期生成待接受修改');
  return { fixture, workId, chapter, record: written.change };
}

function decide(fixture: Fixture, change: PendingChange, decision: 'accept' | 'reject') {
  const view = value(fixture.app.executeAuthor({ method: 'readReview', input: { changeId: change.id } }));
  return fixture.app.executeAuthor({
    method: 'decideReview',
    input: { commandId: randomUUID(), ...target(view), decision }
  });
}

function records(fixture: Fixture) {
  const result = value(fixture.app.executeAuthor({ method: 'snapshot', input: { workId: fixture.work.id } }));
  if (result.kind !== 'work') throw new Error('预期作品快照');
  return result.records;
}

it('出处可指向本会话待审正文；正文未接受时不能接受事件，接受正文后事件绑定新修订且不待复核', async () => {
  const { fixture, workId, chapter, record } = await drafted();
  expect(decide(fixture, record, 'accept')).toMatchObject({ ok: false, error: { message: '请先处理本章正文' } });

  value(decide(fixture, chapter, 'accept'));
  value(decide(fixture, record, 'accept'));
  const [saved] = records(fixture);
  expect(saved!.source).toEqual({
    kind: 'chapter',
    chapterId: fixture.document.id,
    revisionId: fixture.read().revisionId
  });
  expect(value(fixture.app.executeAuthor({ method: 'listSourceReviews', input: { workId } }))).toEqual([]);
});

it('批量接受时正文先写入，事件出处绑定同一事务中的新修订', async () => {
  const { fixture } = await drafted();
  const group = value(
    fixture.app.executeAuthor({ method: 'listReviewItems', input: { sessionId: fixture.context.sessionId } })
  );
  const views = group.map(item =>
    value(fixture.app.executeAuthor({ method: 'readReview', input: { changeId: item.target.changeId } }))
  );
  value(
    fixture.app.executeAuthor({
      method: 'decidePending',
      input: {
        commandId: randomUUID(),
        sessionId: fixture.context.sessionId,
        workId: fixture.work.id,
        decision: 'accept',
        targets: views.map(target)
      }
    })
  );
  expect(records(fixture)[0]!.source).toMatchObject({ revisionId: fixture.read().revisionId });
});

it('正文整篇被拒绝时，出处指向它的事件候选一并拒绝，处理结果为作者拒绝了来源正文', async () => {
  const { fixture, chapter, record } = await drafted();
  value(decide(fixture, chapter, 'reject'));
  expect(
    value(
      fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: fixture.work.id, sessionId: null } })
    )
  ).toEqual([]);
  const contents = value(
    fixture.app.executeAuthor({ method: 'listReviewResults', input: { sessionId: fixture.context.sessionId } })
  );
  expect(contents).toEqual(
    expect.arrayContaining([expect.objectContaining({ targetId: record.targetId, decision: 'sourceRejected' })])
  );
});

it('审阅模式下 Agent 读到的待审正文与事件标为 pending，出处是待审正文的事件不算待复核', async () => {
  const { fixture, workId } = await drafted();
  const read = (context: CreationAgentContext) =>
    value(
      fixture.app.executeAgent(context, { method: 'readDocument', input: { workId, documentId: fixture.document.id } })
    );
  expect(read(fixture.context)).toMatchObject({ pending: true, content: '将军守城。\n公主远行。\n城破。' });
  expect(read({ ...fixture.context, mode: 'discuss' })).toMatchObject({ pending: false });
  const listed = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'listRecords',
      input: { workId, resourceId: null, sourceId: null, asOf: null }
    })
  );
  expect(listed).toMatchObject([{ text: '城破', pending: true, sourceChanged: false }]);
});

it('重发旧的整篇拒绝命令只返回原回执，不拒绝后续新提议的候选和事件', async () => {
  const { fixture, workId, chapter: v1, record: eventV1 } = await drafted();
  const gu = value(fixture.app.executeAuthor({ method: 'listEntries', input: { workId } })).find(
    entry => entry.section === 'resource'
  )!;
  const viewV1 = value(fixture.app.executeAuthor({ method: 'readReview', input: { changeId: v1.id } }));
  const rejectV1Input = { commandId: randomUUID(), ...target(viewV1), decision: 'reject' as const };

  // 首次拒绝 V1：依赖 V1 的旧事件一并拒绝。
  const firstResult = value(
    fixture.app.executeAuthor<'decideReview'>({ method: 'decideReview', input: rejectV1Input })
  );
  expect(firstResult.status).toBe('rejected');
  expect(
    value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId, sessionId: null } }))
  ).toEqual([]);
  expect(
    value(fixture.app.executeAuthor({ method: 'listReviewResults', input: { sessionId: fixture.context.sessionId } }))
  ).toEqual(
    expect.arrayContaining([expect.objectContaining({ targetId: eventV1.targetId, decision: 'sourceRejected' })])
  );

  // 下一轮提议 V2 及出处指向 V2 的新事件。
  const v2 = fixture.propose('将军守城。\n公主远行。\n援军到达。');
  const seenV2 = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'readDocument',
      input: { workId, documentId: fixture.document.id }
    })
  );
  const createdV2 = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRecord',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id],
        text: '援军到达',
        source: { kind: 'chapter', chapterId: fixture.document.id, revisionId: seenV2.revisionId },
        placement: { kind: 'chapter', chapterId: fixture.document.id },
        storyTime: '',
        basis: '援军到达。'
      }
    })
  );
  if (createdV2.kind !== 'pending') throw new Error('预期生成待接受修改');

  // 重放旧拒绝命令：返回原回执，V2 和新事件均保持待审。
  expect(value(fixture.app.executeAuthor({ method: 'decideReview', input: rejectV1Input }))).toEqual(firstResult);
  expect(
    value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId, sessionId: null } })).map(
      item => item.id
    )
  ).toEqual([v2.id, createdV2.change.id]);
});

it('先建事件再提议修改正文并改引待审章节，批量接受后事件绑定新正式修订且不待复核', async () => {
  const fixture = await application();
  const workId = fixture.work.id;
  const gu = value(
    fixture.app.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: null,
        section: 'resource',
        kind: 'document',
        title: '顾长风',
        format: 'txt',
        content: ''
      }
    })
  );
  // 先创建事件（order 较小），出处暂指向当前正式修订。
  const created = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRecord',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id],
        text: '守城',
        source: { kind: 'chapter', chapterId: fixture.document.id, revisionId: fixture.document.revisionId },
        placement: { kind: 'chapter', chapterId: fixture.document.id },
        storyTime: '',
        basis: '将军守城。'
      }
    })
  );
  if (created.kind !== 'pending') throw new Error('预期生成待接受修改');

  // 再提议修改序章（order 较大）。
  const chapter = fixture.propose('将军守城。\n公主远行。\n夜袭破敌。');
  expect(created.change.order).toBeLessThan(chapter.order);
  const seen = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'readDocument',
      input: { workId, documentId: fixture.document.id }
    })
  );
  // 更新已有事件，使其出处指向新的待审正文（沿用原较小 order）。
  const updated = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'updateRecord',
      input: {
        commandId: randomUUID(),
        workId,
        recordId: created.change.targetId,
        expectedRevisionId: created.change.version,
        resourceIds: [gu.id],
        text: '夜袭破敌',
        source: { kind: 'chapter', chapterId: fixture.document.id, revisionId: seen.revisionId },
        placement: { kind: 'chapter', chapterId: fixture.document.id },
        storyTime: '',
        basis: '夜袭破敌。'
      }
    })
  );
  if (updated.kind !== 'pending') throw new Error('预期生成待接受修改');
  expect(updated.change.order).toBeLessThan(chapter.order);

  const items = value(
    fixture.app.executeAuthor({ method: 'listReviewItems', input: { sessionId: fixture.context.sessionId } })
  );
  value(
    fixture.app.executeAuthor({
      method: 'decidePending',
      input: {
        commandId: randomUUID(),
        sessionId: fixture.context.sessionId,
        workId,
        decision: 'accept',
        targets: items.map(item => item.target)
      }
    })
  );
  const latest = fixture.read();
  expect(latest.content).toBe('将军守城。\n公主远行。\n夜袭破敌。');
  expect(records(fixture)[0]!.source).toEqual({
    kind: 'chapter',
    chapterId: fixture.document.id,
    revisionId: latest.revisionId
  });
  expect(value(fixture.app.executeAuthor({ method: 'listSourceReviews', input: { workId } }))).toEqual([]);
});

it('Agent 撤回尚未正式创建的章节或其父目录时，清除以这些新章为出处的事件与关系，保留其他正式章节候选', async () => {
  const fixture = await application();
  const workId = fixture.work.id;
  const createResource = (title: string) =>
    value(
      fixture.app.executeAuthor({
        method: 'createEntry',
        input: {
          commandId: randomUUID(),
          workId,
          parentId: null,
          section: 'resource',
          kind: 'document',
          title,
          format: 'txt',
          content: ''
        }
      })
    );
  const gu = createResource('顾长风');
  const su = createResource('苏晚');

  // 新建待审章节 C，并创建出处指向 C 的事件。
  const draftChapter = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '新章一',
        format: 'txt',
        content: '风起云涌。'
      }
    })
  );
  if (draftChapter.kind !== 'pending') throw new Error('预期生成待接受修改');
  const seenC = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'readDocument',
      input: { workId, documentId: draftChapter.change.targetId }
    })
  );
  const eventOnC = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRecord',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id],
        text: '风起云涌',
        source: { kind: 'chapter', chapterId: draftChapter.change.targetId, revisionId: seenC.revisionId },
        placement: { kind: 'chapter', chapterId: draftChapter.change.targetId },
        storyTime: '',
        basis: '风起云涌。'
      }
    })
  );
  if (eventOnC.kind !== 'pending') throw new Error('预期生成待接受修改');

  // 新建待审目录 D 及其下待审章节 C2，并创建里程碑出处指向 C2 的关系。
  const draftDir = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: null,
        section: 'manuscript',
        kind: 'directory',
        title: '第二卷'
      }
    })
  );
  if (draftDir.kind !== 'pending') throw new Error('预期生成待接受修改');
  const draftChapter2 = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId,
        parentId: draftDir.change.targetId,
        section: 'manuscript',
        kind: 'document',
        title: '新章二',
        format: 'txt',
        content: '结盟。'
      }
    })
  );
  if (draftChapter2.kind !== 'pending') throw new Error('预期生成待接受修改');
  const seenC2 = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'readDocument',
      input: { workId, documentId: draftChapter2.change.targetId }
    })
  );
  const relationOnC2 = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRelation',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id, su.id],
        type: '盟友',
        directed: false,
        titles: ['盟友', '盟友'],
        milestones: [
          {
            id: null,
            kind: 'start',
            source: { kind: 'chapter', chapterId: draftChapter2.change.targetId, revisionId: seenC2.revisionId },
            placement: { kind: 'chapter', chapterId: draftChapter2.change.targetId },
            storyTime: ''
          }
        ],
        basis: '结盟。'
      }
    })
  );
  if (relationOnC2.kind !== 'pending') throw new Error('预期生成待接受修改');

  // 对照组：出处指向正式序章的事件候选。
  const formalEvent = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'createRecord',
      input: {
        commandId: randomUUID(),
        workId,
        resourceIds: [gu.id],
        text: '守城旧事',
        source: { kind: 'chapter', chapterId: fixture.document.id, revisionId: fixture.document.revisionId },
        placement: { kind: 'chapter', chapterId: fixture.document.id },
        storyTime: '',
        basis: '将军守城。'
      }
    })
  );
  if (formalEvent.kind !== 'pending') throw new Error('预期生成待接受修改');

  // 撤回新章 C：C 与指向 C 的事件一并移除。
  const withdrewC = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'deleteEntry',
      input: {
        commandId: randomUUID(),
        workId,
        entryId: draftChapter.change.targetId,
        expectedRevisionId: seenC.revisionId
      }
    })
  );
  expect(withdrewC.kind).toBe('withdrawn');
  const afterC = value(
    fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId, sessionId: null } })
  ).map(item => item.id);
  expect(afterC).not.toContain(draftChapter.change.id);
  expect(afterC).not.toContain(eventOnC.change.id);
  expect(afterC).toContain(relationOnC2.change.id);
  expect(afterC).toContain(formalEvent.change.id);

  // 撤回父目录 D：D、C2 与里程碑指向 C2 的关系一并移除，只剩正式章节的事件候选。
  const withdrewD = value(
    fixture.app.executeAgent(fixture.context, {
      method: 'deleteEntry',
      input: {
        commandId: randomUUID(),
        workId,
        entryId: draftDir.change.targetId,
        expectedRevisionId: draftDir.change.version
      }
    })
  );
  expect(withdrewD.kind).toBe('withdrawn');
  expect(
    value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId, sessionId: null } })).map(
      item => item.id
    )
  ).toEqual([formalEvent.change.id]);
});

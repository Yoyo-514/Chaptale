import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import type { EntrySnapshot } from '@chaptale/creation/contracts';
import type { DecideReviewInput } from '@chaptale/creation/contracts';

import { application, target, value } from './fixtures/review.ts';
import { searchEntries } from './fixtures/search.ts';

it.each([false, true])('正式修订提交后本机进度失败，重启凭回执恢复；逐块=%s', async partial => {
  const fixture = await application();
  const { app, rootDir, work, document, propose } = fixture;
  const change = propose(partial ? '公主回城。' : '将军出征。\n公主远行。');
  const view = value(app.executeAuthor({ method: 'readReview', input: { changeId: change.id } }));
  const input: DecideReviewInput = {
    commandId: randomUUID(),
    ...target(view),
    decision: 'accept',
    ...(partial ? { range: { fromA: 0, toA: 6, fromB: 0, toB: 0 } } : {})
  };
  const fault = new Database(join(rootDir, 'library.sqlite'));
  try {
    fault.exec(
      "CREATE TRIGGER fail_progress BEFORE UPDATE ON pending_changes BEGIN SELECT RAISE(ABORT, '审阅进度故障'); END"
    );
    expect(app.executeAuthor({ method: 'decideReview', input })).toMatchObject({
      ok: false,
      error: { message: '审阅进度故障' }
    });
    const saved = fixture.read();
    expect(saved.content).toBe(partial ? '公主远行。' : '将军出征。\n公主远行。');
    fault.exec('DROP TRIGGER fail_progress');
    await fixture.reopen();
    const pending = value(
      fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: work.id, sessionId: null } })
    );
    expect(pending).toHaveLength(partial ? 1 : 0);
    if (partial) expect((pending[0]!.candidate as EntrySnapshot).content).toBe('公主回城。');
    const retried = value(fixture.app.executeAuthor<'decideReview'>({ method: 'decideReview', input }));
    expect(retried.status).toBe(partial ? 'pending' : 'accepted');
    expect(fixture.read()).toEqual(saved);
    expect(
      value(
        fixture.app.executeAuthor({ method: 'readRevision', input: { workId: work.id, revisionId: saved.revisionId } })
      ).parentRevisionId
    ).toBe(document.revisionId);
  } finally {
    fault.close();
  }
});

it('作品提交失败后重启只保留候选，不恢复尚未执行的接受动作', async () => {
  const fixture = await application();
  const { app, rootDir, work, propose } = fixture;
  const before = fixture.read();
  const change = propose('将军出征。\n公主远行。');
  const view = value(app.executeAuthor({ method: 'readReview', input: { changeId: change.id } }));
  const fault = new Database(join(rootDir, 'works', work.id, 'work.sqlite'));
  try {
    fault.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, '作品回执故障'); END"
    );
    expect(
      app.executeAuthor({
        method: 'decideReview',
        input: { commandId: randomUUID(), ...target(view), decision: 'accept' }
      })
    ).toMatchObject({ ok: false, error: { message: '作品回执故障' } });
    fault.exec('DROP TRIGGER fail_receipt');
    await fixture.reopen();
    expect(
      value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: work.id, sessionId: null } }))
    ).toHaveLength(1);
    expect(fixture.read()).toEqual(before);
    expect(searchEntries(fixture.app, { workId: work.id, query: '出征' })).toEqual([]);
  } finally {
    fault.close();
  }
});

it('甲缺库且有待审修改时，乙仍能列出和处理自己的修改；找回甲后候选原样保留', async () => {
  const fixture = await application();
  const first = fixture.propose('甲的候选');
  const second = value(
    fixture.app.executeAuthor({
      method: 'createWork',
      input: { commandId: randomUUID(), title: '第二部', kind: 'novel' }
    })
  );
  const sessionId = 'session-b';
  const proposed = value(
    fixture.app.executeAgent(
      { sessionId, mode: 'review' },
      {
        method: 'createEntry',
        input: {
          commandId: randomUUID(),
          workId: second.id,
          parentId: null,
          section: 'manuscript',
          kind: 'document',
          title: '乙章',
          format: 'txt',
          content: '旧雪。'
        }
      }
    )
  );
  if (proposed.kind !== 'pending') throw new Error('预期生成待接受修改');
  await fixture.reopen();
  const file = join(fixture.rootDir, 'works', fixture.work.id, 'work.sqlite');
  await rename(file, `${file}.original`);
  const { app } = fixture;
  expect(
    value(app.executeAuthor({ method: 'listPendingChanges', input: { workId: second.id, sessionId: null } }))
  ).toEqual([proposed.change]);
  expect(value(app.executeAuthor({ method: 'listReviewItems', input: { sessionId } }))).toHaveLength(1);
  const view = value(app.executeAuthor({ method: 'readReview', input: { changeId: proposed.change.id } }));
  expect(
    value(
      app.executeAuthor({
        method: 'decideReview',
        input: { commandId: randomUUID(), ...target(view), decision: 'accept' }
      })
    ).status
  ).toBe('accepted');
  expect(value(app.executeAuthor({ method: 'listReviewResults', input: { sessionId } }))).toHaveLength(1);
  await rename(`${file}.original`, file);
  expect(
    value(app.executeAuthor({ method: 'listPendingChanges', input: { workId: fixture.work.id, sessionId: null } }))
  ).toEqual([first]);
});

it('审阅命令号冲突不会留下阻塞恢复的意图，重启后两部作品都可继续审阅', async () => {
  const fixture = await application();
  const { app, work, propose } = fixture;
  const secondWork = value(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '第二部', kind: 'novel' } })
  );
  const secondDoc = value(
    app.executeAuthor({
      method: 'createEntry',
      input: {
        commandId: randomUUID(),
        workId: secondWork.id,
        parentId: null,
        section: 'manuscript',
        kind: 'document',
        title: '第一章',
        format: 'txt',
        content: '旧雪。'
      }
    })
  );
  const secondProposed = value(
    app.executeAgent(
      { sessionId: 'session-b', mode: 'review' },
      {
        method: 'writeDocument',
        input: {
          commandId: randomUUID(),
          workId: secondWork.id,
          documentId: secondDoc.id,
          expectedRevisionId: secondDoc.revisionId,
          title: secondDoc.title,
          format: 'txt',
          content: '新雪。'
        }
      }
    )
  );
  if (secondProposed.kind !== 'pending') throw new Error('预期生成待接受修改');

  const changeA = propose('将军出征。\n公主远行。');
  const viewA = value(app.executeAuthor({ method: 'readReview', input: { changeId: changeA.id } }));
  const reusedCommandId = randomUUID();
  value(
    app.executeAuthor({
      method: 'decideReview',
      input: { commandId: reusedCommandId, ...target(viewA), decision: 'accept' }
    })
  );

  const nextDoc = fixture.read();
  const changeB = value(
    app.executeAgent(fixture.context, {
      method: 'writeDocument',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        documentId: nextDoc.id,
        expectedRevisionId: nextDoc.revisionId,
        title: nextDoc.title,
        format: 'txt',
        content: '将军凯旋。\n公主远行。'
      }
    })
  );
  if (changeB.kind !== 'pending') throw new Error('预期生成待接受修改');
  const viewB = value(app.executeAuthor({ method: 'readReview', input: { changeId: changeB.change.id } }));

  // 单项审阅复用命令号 K 接受候选 B：立即报冲突，且不得留下脏意图。
  expect(
    app.executeAuthor({
      method: 'decideReview',
      input: { commandId: reusedCommandId, ...target(viewB), decision: 'accept' }
    })
  ).toMatchObject({ ok: false, error: { message: '同一命令不能用于不同操作或参数' } });

  // 批量审阅复用同一命令号 K 同样立即报冲突，且不阻塞后续操作。
  expect(
    app.executeAuthor({
      method: 'decidePending',
      input: {
        commandId: reusedCommandId,
        workId: work.id,
        sessionId: fixture.context.sessionId,
        targets: [target(viewB)],
        decision: 'accept'
      }
    })
  ).toMatchObject({ ok: false, error: { message: '同一命令不能用于不同操作或参数' } });

  await fixture.reopen();
  // 重启后两部作品都能正常列出与处理待审修改。
  expect(
    value(
      fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: secondWork.id, sessionId: null } })
    )
  ).toHaveLength(1);
  const viewSecond = value(
    fixture.app.executeAuthor({ method: 'readReview', input: { changeId: secondProposed.change.id } })
  );
  expect(
    value(
      fixture.app.executeAuthor({
        method: 'decideReview',
        input: { commandId: randomUUID(), ...target(viewSecond), decision: 'accept' }
      })
    ).status
  ).toBe('accepted');
  expect(
    value(
      fixture.app.executeAuthor({
        method: 'decideReview',
        input: { commandId: randomUUID(), ...target(viewB), decision: 'accept' }
      })
    ).status
  ).toBe('accepted');
});

it('恢复阶段隔离遗留的冲突意图，但对真正损坏的回执继续报错', async () => {
  const fixture = await application();
  const { app, rootDir, work, propose } = fixture;
  const secondWork = value(
    app.executeAuthor({ method: 'createWork', input: { commandId: randomUUID(), title: '另一部', kind: 'novel' } })
  );
  const changeA = propose('将军出征。\n公主远行。');
  const viewA = value(app.executeAuthor({ method: 'readReview', input: { changeId: changeA.id } }));
  const reusedCommandId = randomUUID();
  value(
    app.executeAuthor({
      method: 'decideReview',
      input: { commandId: reusedCommandId, ...target(viewA), decision: 'accept' }
    })
  );

  const nextDoc = fixture.read();
  const changeB = value(
    app.executeAgent(fixture.context, {
      method: 'writeDocument',
      input: {
        commandId: randomUUID(),
        workId: work.id,
        documentId: nextDoc.id,
        expectedRevisionId: nextDoc.revisionId,
        title: nextDoc.title,
        format: 'txt',
        content: '将军凯旋。\n公主远行。'
      }
    })
  );
  if (changeB.kind !== 'pending') throw new Error('预期生成待接受修改');
  const viewB = value(app.executeAuthor({ method: 'readReview', input: { changeId: changeB.change.id } }));

  // 注入模拟旧版本遗留的单条与批量冲突意图。
  const libraryDb = new Database(join(rootDir, 'library.sqlite'));
  try {
    libraryDb.prepare('INSERT INTO review_intents (commandId, input) VALUES (?, ?)').run(
      reusedCommandId,
      JSON.stringify({
        input: { commandId: reusedCommandId, ...target(viewB), decision: 'accept' },
        results: []
      })
    );
    libraryDb.prepare('INSERT INTO review_batch_intents (commandId, input) VALUES (?, ?)').run(
      reusedCommandId,
      JSON.stringify({
        input: {
          commandId: reusedCommandId,
          workId: work.id,
          sessionId: fixture.context.sessionId,
          targets: [target(viewB)],
          decision: 'accept'
        },
        results: []
      })
    );
  } finally {
    libraryDb.close();
  }

  await fixture.reopen();
  expect(
    value(
      fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: secondWork.id, sessionId: null } })
    )
  ).toEqual([]);
  expect(
    value(fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: work.id, sessionId: null } }))
  ).toHaveLength(1);

  // 真正损坏的回执 JSON 不可被静默吞掉。
  const libDb2 = new Database(join(rootDir, 'library.sqlite'));
  const workDb = new Database(join(rootDir, 'works', work.id, 'work.sqlite'));
  try {
    // 直接损坏已有合法回执 reusedCommandId 的 result 字段，并注入同参数意图触发恢复读取。
    workDb.prepare('UPDATE command_receipts SET result = ? WHERE commandId = ?').run('{broken-json', reusedCommandId);
    libDb2.prepare('INSERT INTO review_intents (commandId, input) VALUES (?, ?)').run(
      reusedCommandId,
      JSON.stringify({
        input: { commandId: reusedCommandId, ...target(viewA), decision: 'accept' },
        results: []
      })
    );
  } finally {
    libDb2.close();
    workDb.close();
  }

  await fixture.reopen();
  expect(
    fixture.app.executeAuthor({ method: 'listPendingChanges', input: { workId: work.id, sessionId: null } })
  ).toMatchObject({ ok: false });
});

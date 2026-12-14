import { createAssistantMessageEventStream, type ImageContent, type TextContent } from '@earendil-works/pi-ai';
import {
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  SessionManager
} from '@earendil-works/pi-coding-agent';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { expect, it } from 'vitest';

import type { CreationApplication } from '@chaptale/creation/application';

import {
  existingSessionAttachmentsDir,
  materializeAttachments,
  sessionAttachmentsDir
} from '../../attachments/index.ts';
import { type ChatEntryReference, instructionsEntryType, modeEntryType } from '../../protocol/index.ts';
import {
  app,
  builtin,
  capture,
  captured,
  create,
  offlineModel,
  open,
  options,
  restart,
  root,
  settled,
  setupHost,
  view,
  zeroUsage
} from './host-fixture.ts';

setupHost();

const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

const visionModelRef = { provider: 'application-vision', id: 'vision-model' };

function registerVisionProvider() {
  options.modelRuntime.registerProvider(visionModelRef.provider, {
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'offline-vision',
    api: 'application-vision',
    models: [{ id: visionModelRef.id, ...offlineModel, input: ['text' as const, 'image' as const] }],
    streamSimple: (target, context) => {
      captured.push(structuredClone(context.messages));
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() =>
        stream.push({
          type: 'error',
          reason: 'error',
          error: {
            role: 'assistant',
            content: [],
            api: target.api,
            provider: target.provider,
            model: target.id,
            usage: zeroUsage,
            stopReason: 'error',
            errorMessage: '离线视觉捕获结束',
            timestamp: Date.now()
          }
        })
      );
      return stream;
    }
  });
}

it('snapshot.models 暴露 supportsImages 能力标记', async () => {
  registerVisionProvider();
  const list = app.snapshot().models;
  expect(list.find(item => item.provider === capture.provider && item.id === capture.id)?.supportsImages).toBe(false);
  expect(
    list.find(item => item.provider === visionModelRef.provider && item.id === visionModelRef.id)?.supportsImages
  ).toBe(true);
});

it('支持 @ 引用与图片/文件附件：请求前按模型能力注水，JSONL 不含 base64 与本机绝对路径，切纯文本模型优雅降级', async () => {
  registerVisionProvider();
  const id = await create(undefined, visionModelRef);
  const notePath = join(root, 'reference-notes.txt');
  await writeFile(notePath, '明史职官志摘录');

  const references: ChatEntryReference[] = [
    { workId: 'w-1', entryId: 'e-1', title: '第一章', section: 'manuscript', kind: 'document' },
    { workId: 'w-1', entryId: 'e-1', title: '第一章', section: 'manuscript', kind: 'document' }, // 重复项应自动去重
    { workId: 'w-1', entryId: 'd-1', title: '设定集', section: 'resource', kind: 'directory' }
  ];

  // 空正文 + 图片与非图片附件允许直接发送。
  let done = settled();
  await app.execute({
    method: 'prompt',
    input: {
      id,
      text: '',
      references,
      attachments: [
        { source: 'bytes', data: png1x1, name: '分镜草图.png', mimeType: 'image/png' },
        { source: 'path', path: notePath }
      ]
    }
  });
  await done;

  const sent = view(id).messages.find(message => message.role === 'user')!;
  expect(sent.text).toBe('');
  expect(sent.references).toHaveLength(2);
  expect(sent.attachments).toHaveLength(2);
  const imageAttachment = sent.attachments!.find(item => item.kind === 'image')!;
  const fileAttachment = sent.attachments!.find(item => item.kind === 'file')!;

  // 校验实际发给视觉模型的消息：包含 ImageContent 和非图片文件的真实绝对路径。
  const modelUserMessage = captured[0]!.find(message => message.role === 'user')!;
  expect(Array.isArray(modelUserMessage.content)).toBe(true);
  const blocks = modelUserMessage.content as (TextContent | ImageContent)[];
  const textBlock = blocks.find(block => block.type === 'text') as TextContent;
  const imageBlock = blocks.find(block => block.type === 'image') as ImageContent;
  expect(imageBlock).toBeDefined();
  expect(imageBlock.mimeType).toBe('image/png');
  expect(imageBlock.data.length).toBeGreaterThan(20);
  expect(textBlock.text).toContain('<referenced_entries>');
  expect(textBlock.text).toContain('文稿《第一章》');
  expect(textBlock.text).toContain('资料目录《设定集》');

  const locatedFile = (await app.execute({
    method: 'locateAttachment',
    input: { id, attachmentId: fileAttachment.id }
  })) as { path: string; name: string };
  expect(locatedFile.name).toBe('reference-notes.txt');
  expect(textBlock.text).toContain(locatedFile.path);

  // 校验 JSONL 文件本身轻量，不包含图片 base64 与本机绝对路径。
  const sessionFile = view(id).file;
  const rawJsonl = await readFile(sessionFile, 'utf8');
  expect(rawJsonl).not.toContain(imageBlock.data);
  expect(rawJsonl).not.toContain(locatedFile.path);
  expect(rawJsonl).toContain(imageAttachment.id);

  // 中途切到纯文本模型后继续发送纯文本：历史图片跳过 ImageContent 并给出说明，不阻塞对话。
  await app.execute({ method: 'model', input: { id, model: capture } });
  captured.length = 0;
  done = settled();
  await app.execute({ method: 'prompt', input: { id, text: '基于上面的材料继续分析' } });
  await done;

  const downgradedHistory = captured[0]!.find(
    message => message.role === 'user' && JSON.stringify(message.content).includes('分镜草图.png')
  )!;
  if (Array.isArray(downgradedHistory.content)) {
    expect(downgradedHistory.content.some(block => block.type === 'image')).toBe(false);
    const downgradedText = downgradedHistory.content
      .filter((block): block is TextContent => block.type === 'text')
      .map(block => block.text)
      .join('');
    expect(downgradedText).toContain('当前模型不支持读图');
  } else {
    expect(downgradedHistory.content).toContain('当前模型不支持读图');
  }

  // 删除原件文件后再继续对话：优雅降级提示缺失，不崩溃。
  await rm(locatedFile.path);
  captured.length = 0;
  done = settled();
  await app.execute({ method: 'prompt', input: { id, text: '再确认一下' } });
  await done;
  expect(JSON.stringify(captured[0])).toContain('原件文件已缺失');

  // 重开后引用与附件元数据依然完整。
  await app.execute({ method: 'close', input: { id } });
  const reopened = await open({ file: sessionFile });
  const reopenedUser = view(reopened).messages.find(message => message.role === 'user')!;
  expect(reopenedUser.references).toEqual(sent.references);
  expect(reopenedUser.attachments).toEqual(sent.attachments);
});

it('纯文本模型拒绝发送图片附件并回滚新建目录，不留孤儿文件', async () => {
  const id = await create(undefined, capture);
  const sessionId = view(id).sessionId!;
  const sessionFile = view(id).file;

  await expect(
    app.execute({
      method: 'prompt',
      input: {
        id,
        text: '看这张图',
        attachments: [{ source: 'bytes', data: png1x1, name: 'pic.png', mimeType: 'image/png' }]
      }
    })
  ).rejects.toThrow('当前模型不支持图片');

  const dir = sessionAttachmentsDir(sessionFile, sessionId);
  await expect(
    stat(dir).then(
      () => true,
      () => false
    )
  ).resolves.toBe(true); // 父目录可能已建，但子项已清空
  // 检查没有任何附件子目录残留
  const { readdir } = await import('node:fs/promises');
  expect(await readdir(dir)).toEqual([]);
});

it('原生只读工具自动放行当前会话附件目录，写工具与其他会话附件目录仍需授权', async () => {
  await restart({
    tools: cwd => [
      defineTool(createReadToolDefinition(cwd)),
      defineTool(createLsToolDefinition(cwd)),
      defineTool(createWriteToolDefinition(cwd))
    ]
  });

  const first = await create(undefined, capture);
  const second = await create(undefined, capture);

  const firstAttachment = (
    await materializeAttachments(view(first).file, view(first).sessionId!, [
      { source: 'bytes', data: Buffer.from('会话一的资料'), name: 'doc1.txt', mimeType: 'text/plain' }
    ])
  ).attachments[0]!;
  const firstLocated = (await app.execute({
    method: 'locateAttachment',
    input: { id: first, attachmentId: firstAttachment.id }
  })) as { path: string };

  const runTool = (sessionId: string, name: string, input: Record<string, unknown>) =>
    app
      .liveSession(sessionId)!
      .agent.state.tools.find(tool => tool.name === name)!
      .execute(`${name}-${Math.random()}`, input);

  // 当前会话 read / ls 自动放行，不产生审批。
  const readRes = await runTool(first, 'read', { path: firstLocated.path });
  expect(JSON.stringify(readRes.content)).toContain('会话一的资料');
  const lsRes = await runTool(first, 'ls', { path: dirname(firstLocated.path) });
  expect(JSON.stringify(lsRes.content)).toContain('doc1.txt');
  expect(app.snapshot().approvals).toEqual([]);

  // 另一个会话读第一会话的附件目录仍须授权。
  const crossRead = runTool(second, 'read', { path: firstLocated.path });
  await expect.poll(() => app.snapshot().approvals.length).toBe(1);
  await app.execute({ method: 'approve', input: { id: app.snapshot().approvals[0]!.id, allow: false } });
  await expect(crossRead).rejects.toThrow('工具调用未获授权');

  // 当前会话用 write 写自己附件目录也必须授权。
  const writeCall = runTool(first, 'write', { path: firstLocated.path, content: '篡改' });
  await expect.poll(() => app.snapshot().approvals.length).toBe(1);
  await app.execute({ method: 'approve', input: { id: app.snapshot().approvals[0]!.id, allow: false } });
  await expect(writeCall).rejects.toThrow('工具调用未获授权');
});

it('排队与撤回、编辑分叉（复用 existing 附件与失败前校验）、删除与备份只读历史定位均正常工作', async () => {
  registerVisionProvider();
  let hangFirst = true;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => {
    markStarted = resolve;
  });

  const queueModel = { provider: 'queue-vision', id: 'qv' };
  options.modelRuntime.registerProvider(queueModel.provider, {
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'offline-qv',
    api: 'application-qv',
    models: [{ id: queueModel.id, ...offlineModel, input: ['text' as const, 'image' as const] }],
    streamSimple: (target, _context, request) => {
      const stream = createAssistantMessageEventStream();
      if (hangFirst) {
        hangFirst = false;
        request?.signal?.addEventListener(
          'abort',
          () =>
            stream.push({
              type: 'error',
              reason: 'aborted',
              error: {
                role: 'assistant',
                content: [],
                api: target.api,
                provider: target.provider,
                model: target.id,
                usage: zeroUsage,
                stopReason: 'aborted',
                errorMessage: '已取消',
                timestamp: Date.now()
              }
            }),
          { once: true }
        );
        markStarted();
      } else {
        queueMicrotask(() =>
          stream.push({
            type: 'error',
            reason: 'error',
            error: {
              role: 'assistant',
              content: [],
              api: target.api,
              provider: target.provider,
              model: target.id,
              usage: zeroUsage,
              stopReason: 'error',
              errorMessage: '离线结束',
              timestamp: Date.now()
            }
          })
        );
      }
      return stream;
    }
  });

  const id = await create(undefined, queueModel);
  await app.execute({ method: 'prompt', input: { id, text: '第一轮' } });
  await started;

  const ref: ChatEntryReference = {
    workId: 'w-1',
    entryId: 'e-9',
    title: '人物表',
    section: 'resource',
    kind: 'document'
  };
  await app.execute({
    method: 'prompt',
    input: {
      id,
      text: '排队带附件',
      delivery: 'followUp',
      references: [ref],
      attachments: [{ source: 'bytes', data: Buffer.from('附带草稿'), name: 'draft.txt', mimeType: 'text/plain' }]
    }
  });

  const lastUser = (sessionId: string) => [...view(sessionId).messages].reverse().find(m => m.role === 'user')!;

  expect(view(id).queued).toHaveLength(1);
  expect(view(id).queued![0]!.references).toEqual([ref]);
  expect(view(id).queued![0]!.attachments).toHaveLength(1);

  const dequeued = (await app.execute({ method: 'dequeue', input: { id, delivery: 'followUp', index: 0 } })) as {
    text: string;
    references?: ChatEntryReference[];
    attachments?: { id: string; name: string }[];
  };
  expect(dequeued.text).toBe('排队带附件');
  expect(dequeued.references).toEqual([ref]);
  expect(dequeued.attachments?.[0]?.name).toBe('draft.txt');

  await app.execute({ method: 'cancel', input: { id } });

  // 在空闲状态发送带附件的消息，再编辑分叉：
  let done = settled();
  await app.execute({
    method: 'prompt',
    input: {
      id,
      text: '原版消息',
      attachments: [{ source: 'existing', attachmentId: dequeued.attachments![0]!.id }]
    }
  });
  await done;

  const targetUser = lastUser(id);
  const origAttachmentId = targetUser.attachments![0]!.id;

  // 切纯文本模型后尝试编辑并加图片：必须先失败，不能破坏会话树分叉。
  await app.execute({ method: 'model', input: { id, model: capture } });
  await expect(
    app.execute({
      method: 'editMessage',
      input: {
        id,
        entryId: targetUser.entryId!,
        text: '失败编辑',
        attachments: [{ source: 'bytes', data: png1x1, name: 'bad.png', mimeType: 'image/png' }]
      }
    })
  ).rejects.toThrow('当前模型不支持图片');
  expect(lastUser(id).text).toBe('原版消息');

  // 切回视觉模型，编辑并保留 existing 附件 + 新增一张图片。
  await app.execute({ method: 'model', input: { id, model: queueModel } });
  done = settled();
  await app.execute({
    method: 'editMessage',
    input: {
      id,
      entryId: targetUser.entryId!,
      text: '修订版消息',
      references: [ref],
      attachments: [
        { source: 'existing', attachmentId: origAttachmentId },
        { source: 'bytes', data: png1x1, name: 'new.png', mimeType: 'image/png' }
      ]
    }
  });
  await done;

  const editedUser = lastUser(id);
  expect(editedUser.text).toBe('修订版消息');
  expect(editedUser.references).toEqual([ref]);
  expect(editedUser.attachments?.map(a => a.name)).toEqual(['draft.txt', 'new.png']);
  expect(editedUser.attachments![0]!.id).toBe(origAttachmentId);

  // 回收站接收一整个目录，JSONL 与附件仍可按原生会话 ID 配对。
  const sessionId = view(id).sessionId!;
  const sessionFile = view(id).file;
  const expectedAttachDir = await existingSessionAttachmentsDir(sessionFile, sessionId);
  expect(expectedAttachDir).toBeTruthy();

  const bytes = await readFile(sessionFile);
  const oldAttachment = join(expectedAttachDir!, origAttachmentId, 'draft.txt');
  const contents = await readFile(oldAttachment);
  const deleted = (await app.execute({ method: 'deleteSessions', input: { sessionIds: [sessionId] } })) as {
    files: string[];
  };
  expect(deleted.files).toHaveLength(1);
  const moved = join(deleted.files[0]!, basename(sessionFile));
  expect(await readFile(moved)).toEqual(bytes);
  expect(await readFile(join(sessionAttachmentsDir(moved, sessionId), origAttachmentId, 'draft.txt'))).toEqual(
    contents
  );
  await expect(stat(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(expectedAttachDir!)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('未归属会话归入作品迁移附件目录，备份只读历史可通过原生会话 ID 定位附件', async () => {
  const now = Date.now();
  const work = { id: 'work-1', title: '测试作品', kind: 'novel', createdAt: now, updatedAt: now } as const;
  const workDir = join(root, 'works', work.id);
  const filesDir = join(workDir, 'files');
  const backupDir = join(workDir, 'history');
  await mkdir(backupDir, { recursive: true });

  const fakeCreation = {
    useWork: (_workId: string, run: () => Promise<unknown>) => run(),
    registeredWork: (workId: string) => (workId === work.id ? work : undefined),
    registeredWorkFileDirs: () => [{ workId: work.id, filesDir }],
    workFilesDir: () => filesDir,
    execute: async () => ({ ok: true, value: workDir }),
    executeAuthor: (cmd: { method: string }) => {
      if (cmd.method === 'readWritingGuidelines') {
        return { ok: true, value: '' };
      }
      if (
        cmd.method === 'listReviewResults' ||
        cmd.method === 'listPendingChanges' ||
        cmd.method === 'listReviewItems'
      ) {
        return { ok: true, value: [] };
      }
      return { ok: true, value: undefined };
    }
  } as unknown as CreationApplication;

  await restart({ creation: fakeCreation });

  // 1) 未归属会话写入附件后归入 work-1，附件目录随之迁移。
  const id = await create(undefined, capture);
  const done = settled();
  await app.execute({
    method: 'prompt',
    input: {
      id,
      text: '待归属消息',
      attachments: [{ source: 'bytes', data: Buffer.from('随行文件'), name: 'carry.txt', mimeType: 'text/plain' }]
    }
  });
  await done;
  const sessionId = view(id).sessionId!;
  const attachId = view(id).messages.find(m => m.role === 'user')!.attachments![0]!.id;

  const original = view(id).file;
  const historyBytes = await readFile(original);
  const target = join(options.sessionDir, 'work-1', basename(original));
  const conflict = sessionAttachmentsDir(target, sessionId);
  await mkdir(conflict, { recursive: true });
  await writeFile(join(conflict, '已有文件'), '原件');
  const assign = () => app.execute({ method: 'assignSession', input: { sessionId, workId: 'work-1' } });
  await expect(assign()).rejects.toThrow();
  expect(await readFile(original)).toEqual(historyBytes);
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await app.execute({ method: 'history', input: undefined })).toMatchObject([
    { id: sessionId, workId: null, file: original }
  ]);
  const beforeRetry = (await app.execute({ method: 'locateAttachment', input: { id, attachmentId: attachId } })) as {
    path: string;
  };
  expect(await readFile(beforeRetry.path, 'utf8')).toBe('随行文件');
  expect(await readFile(join(conflict, '已有文件'), 'utf8')).toBe('原件');
  await rename(conflict, join(root, '保留原件'));
  const assignedId = (await assign()) as string;
  const locatedAfterMove = (await app.execute({
    method: 'locateAttachment',
    input: { id: assignedId, attachmentId: attachId }
  })) as { path: string };
  expect(locatedAfterMove.path).toContain(join(options.sessionDir, 'work-1', 'attachments', sessionId));
  expect(await readFile(locatedAfterMove.path, 'utf8')).toBe('随行文件');

  // 2) 作品恢复出来的只读备份历史也能定位其 history/attachments/<realSessionId>/...
  const backupManager = SessionManager.create(workDir, backupDir);
  backupManager.appendCustomEntry(instructionsEntryType, { entries: builtin });
  backupManager.appendCustomEntry(modeEntryType, { mode: 'review' });
  backupManager.appendMessage({ role: 'user', content: '归档消息', timestamp: Date.now() });
  const backupFile = backupManager.getSessionFile()!;
  const backupRealId = backupManager.getSessionId();
  const backupAttach = (
    await materializeAttachments(backupFile, backupRealId, [
      { source: 'bytes', data: Buffer.from('归档附件'), name: 'archive.txt', mimeType: 'text/plain' }
    ])
  ).attachments[0]!;

  const backupOpenId = await open({ file: backupFile });
  expect(view(backupOpenId).sessionId).toMatch(/^backup:work-1:/);
  const backupLocated = (await app.execute({
    method: 'locateAttachment',
    input: { id: backupOpenId, attachmentId: backupAttach.id }
  })) as { path: string; name: string };
  expect(backupLocated.name).toBe('archive.txt');
  expect(await readFile(backupLocated.path, 'utf8')).toBe('归档附件');
  const deleted = (await app.execute({
    method: 'deleteSessions',
    input: { sessionIds: [view(backupOpenId).sessionId!] }
  })) as { files: string[] };
  expect(deleted.files).toHaveLength(1);
  expect(
    await readFile(join(deleted.files[0]!, 'attachments', backupRealId, backupAttach.id, 'archive.txt'), 'utf8')
  ).toBe('归档附件');
  await expect(stat(backupLocated.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(locatedAfterMove.path, 'utf8')).toBe('随行文件');
});

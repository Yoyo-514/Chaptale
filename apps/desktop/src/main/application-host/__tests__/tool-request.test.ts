import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { createHostApplication } from '@chaptale/agent-host/application';
import { CreationApplication } from '@chaptale/creation/application';
import { openCreationStorage } from '@chaptale/storage';

interface ChatRequest {
  tools: { function: { name: string; parameters: { type?: string } } }[];
  messages: { role: string; content: string }[];
}

it('OpenAI 兼容请求按模式声明作品工具，连续发送保持旧消息前缀和工具声明', async () => {
  const requests: ChatRequest[] = [];
  // 本地端点只记录请求并拒绝，不产生模型回复。
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body) as ChatRequest);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '离线端点' } }));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const root = await mkdtemp(join(tmpdir(), 'chaptale-tool-request-'));
  const creation = new CreationApplication(await openCreationStorage({ rootDir: join(root, 'creation') }));
  const host = await createHostApplication({
    cwd: join(root, 'work'),
    agentDir: join(root, 'agent'),
    configDir: join(root, 'config'),
    sessionDir: join(root, 'sessions'),
    settingsFile: join(root, 'config', 'settings.json'),
    creation
  });
  try {
    await host.execute({
      method: 'saveProvider',
      input: {
        id: 'offline-request',
        apiKey: 'offline-test-only',
        config: {
          baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          api: 'openai-completions',
          models: [{ id: 'offline', name: '离线请求', contextWindow: 8192, maxTokens: 128 }]
        }
      }
    });
    const id = (await host.execute({
      method: 'create',
      input: { model: { provider: 'offline-request', id: 'offline' }, workId: null }
    })) as string;
    async function send(text: string) {
      const index = requests.length;
      await host.execute({ method: 'prompt', input: { id, text } });
      await expect.poll(() => host.snapshot().sessions.find(s => s.id === id)?.running).toBe(false);
      expect(requests).toHaveLength(index + 1);
      return requests[index]!;
    }
    const reads = ['read', 'work_ls', 'work_read', 'work_grep', 'work_search', 'tool_search', 'codemode'];
    const review = await send('列出作品');
    const tools = review.tools.map(tool => tool.function);
    expect(tools.map(tool => tool.name).sort()).toEqual([...reads, 'work_write', 'work_edit'].sort());
    expect(tools.filter(tool => tool.parameters.type !== 'object').map(tool => tool.name)).toEqual([]);
    expect(review.messages[0].content).toContain('审阅模式');
    expect(review.messages[0].content).toContain('work_relation_write');
    const next = await send('继续查阅');
    expect(next.tools).toEqual(review.tools);
    expect(next.messages.slice(0, review.messages.length)).toEqual(review.messages);

    await host.execute({ method: 'mode', input: { id, mode: 'direct' } });
    const direct = await send('确认当前模式');
    expect(direct.tools).toEqual(review.tools);
    expect(direct.messages[0].content).toContain('直接修改模式');
    expect(direct.messages[0].content).not.toContain('审阅模式');

    await host.execute({ method: 'mode', input: { id, mode: 'discuss' } });
    const discussion = await send('讨论剧情');
    expect(discussion.tools.map(tool => tool.function.name).sort()).toEqual(reads.sort());
    expect(discussion.messages[0].content).toContain('讨论模式');
    expect(discussion.messages[0].content).toContain('work_record_ls');
    expect(discussion.messages[0].content).not.toContain('work_record_write');
    expect(discussion.messages[0].content).not.toContain('work_mv');

    await host.execute({
      method: 'instructions',
      input: { id, entries: [{ role: 'system', name: '个人指令', text: '只看伏笔', enabled: true }] }
    });
    const reloaded = await send('继续');
    expect(reloaded.tools).toEqual(discussion.tools);
    expect(reloaded.messages[0].content).toContain('只看伏笔');
  } finally {
    await host.dispose();
    creation.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

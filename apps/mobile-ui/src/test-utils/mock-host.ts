import type { AgentClient, HostCommands, HostEvent, HostState } from '@chaptale/agent-host/protocol';
import type { CreationClient, CreationCommands, CreationEvent, Entry, Work } from '@chaptale/creation/contracts';

import type { HostClients } from '@/platform';

type AgentHandler = <M extends keyof HostCommands>(
  method: M,
  input: HostCommands[M]['input']
) => Promise<HostCommands[M]['output']> | HostCommands[M]['output'];

type CreationHandler = <M extends keyof CreationCommands>(
  method: M,
  input: CreationCommands[M]['input']
) => Promise<CreationCommands[M]['output']> | CreationCommands[M]['output'];

export interface FakeHostController {
  clients: HostClients;
  agentCalls: { method: string; input: unknown }[];
  creationCalls: { method: string; input: unknown }[];
  emitAgent: (event: HostEvent) => void;
  emitCreation: (event: CreationEvent) => void;
}

export function createBaseHostState(overrides: Partial<HostState> = {}): HostState {
  return {
    cursor: 1,
    settings: {
      defaultInstructions: [],
      editorInstructions: [],
      lastEditorModel: null,
      namedInstructions: [],
      defaultMode: 'review',
      lastModel: { provider: 'openai', id: 'gpt-4.1' },
      toolPermissions: []
    },
    models: [{ provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1' }],
    sessions: [],
    approvals: [],
    tools: [],
    ...overrides
  };
}

export function createSampleWork(overrides: Partial<Work> = {}): Work {
  return {
    id: 'work-1',
    title: '长夜行',
    kind: 'novel',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

export function createSampleEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: 'entry-1',
    parentId: null,
    section: 'manuscript',
    kind: 'document',
    title: '第一章',
    position: 0,
    format: 'markdown',
    fileName: null,
    wordCount: 4,
    charCount: 4,
    revisionId: 'rev-1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

export function createFakeHost(
  options: {
    onAgent?: AgentHandler;
    onCreation?: CreationHandler;
  } = {}
): FakeHostController {
  const agentListeners = new Set<(event: HostEvent) => void>();
  const creationListeners = new Set<(event: CreationEvent) => void>();
  const agentCalls: { method: string; input: unknown }[] = [];
  const creationCalls: { method: string; input: unknown }[] = [];

  const agent: AgentClient = {
    async request(method, input) {
      agentCalls.push({ method, input });
      if (options.onAgent) return await options.onAgent(method, input);
      throw new Error(`未处理的 agent 请求：${String(method)}`);
    },
    subscribe(listener) {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    }
  };

  const creation: CreationClient = {
    async request(method, input) {
      creationCalls.push({ method, input });
      if (options.onCreation) return await options.onCreation(method, input);
      throw new Error(`未处理的 creation 请求：${String(method)}`);
    },
    subscribe(listener) {
      creationListeners.add(listener);
      return () => {
        creationListeners.delete(listener);
      };
    }
  };

  return {
    clients: { agent, creation },
    agentCalls,
    creationCalls,
    emitAgent(event) {
      for (const listener of agentListeners) listener(event);
    },
    emitCreation(event) {
      for (const listener of creationListeners) listener(event);
    }
  };
}

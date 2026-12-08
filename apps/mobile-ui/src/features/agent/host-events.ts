import type { HostEvent, HostState } from '@chaptale/agent-host/protocol';

/** 把宿主事件按游标合并进界面快照；旧游标的事件直接丢弃。 */
export function applyHostEvent(snapshot: HostState, event: HostEvent): void {
  if (event.cursor <= snapshot.cursor) return;
  snapshot.cursor = event.cursor;
  const findSession = (id: string) => snapshot.sessions.find(item => item.id === id);

  switch (event.kind) {
    case 'session': {
      const index = snapshot.sessions.findIndex(item => item.id === event.session.id);
      if (index === -1) snapshot.sessions.push(event.session);
      else snapshot.sessions[index] = event.session;
      break;
    }
    case 'message': {
      const target = findSession(event.id);
      if (!target) return;
      const messages = target.messages;
      if (event.message.role === 'toolResult') {
        for (let index = event.index - 1; index >= 0; index--) {
          const parent = messages[index]?.tools.find(tool => tool.id === event.message.toolCallId);
          if (parent) {
            delete parent.nestedTools;
            break;
          }
        }
      }
      messages[event.index] = event.message;
      break;
    }
    case 'delta': {
      const msg = findSession(event.id)?.messages[event.index];
      if (msg) msg[event.field] += event.text;
      break;
    }
    case 'tool': {
      const parent = findSession(event.id)?.messages[event.index]?.tools.find(tool => tool.id === event.parentCallId);
      if (!parent) return;
      const calls = (parent.nestedTools ??= []);
      const index = calls.findIndex(call => call.id === event.call.id);
      if (index === -1) calls.push(event.call);
      else calls[index] = event.call;
      break;
    }
    case 'queue': {
      const target = findSession(event.id);
      if (target) target.queued = event.queued;
      break;
    }
    case 'running': {
      const target = findSession(event.id);
      if (!target) return;
      target.running = event.running;
      target.compacting = event.compacting;
      target.error = event.error;
      target.noticeLevel = event.noticeLevel;
      target.retrying = event.retrying;
      break;
    }
    case 'usage': {
      const target = findSession(event.id);
      if (target) target.usage = event.usage;
      break;
    }
    case 'closed':
      snapshot.sessions = snapshot.sessions.filter(item => item.id !== event.id);
      break;
    case 'approval':
      snapshot.approvals.push(event.approval);
      break;
    case 'approval-closed':
      snapshot.approvals = snapshot.approvals.filter(approval => approval.id !== event.id);
      break;
    case 'models':
      snapshot.models = event.models;
      break;
    case 'settings':
      snapshot.settings = event.settings;
      break;
  }
}

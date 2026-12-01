import type { StoredMessage } from '@shared/domain/chat-domain';
import type { ChatViewMessage, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { WebSessionDeps } from './web-session-ports';

export const WEB_SESSION_LIMITS = {
  outbox: 200,
  requestKeys: 1000,
  messages: 2000,
  snapshotConversations: 200,
  snapshotMessages: 300,
} as const;

export type WebSessionErrorCode = 'closed' | 'conflict' | 'unknown-conversation' | 'capacity';

/** Plain failure; the HTTP adapter decides how it is reported. */
export class WebSessionError extends Error {
  constructor(readonly code: WebSessionErrorCode, message: string) {
    super(message);
    this.name = 'WebSessionError';
  }
}

export interface WebSessionApplication {
  snapshot(convId?: number): ChatViewSnapshot;
  send(input: { convId: number; body: string; requestKey: string }): Promise<string>;
  retry(id: string): boolean;
  /** Called by the transport adapter for every message the engine appends. */
  recordMessage(message: StoredMessage): void;
  stop(): void;
}

export function createWebSessionApplication(deps: WebSessionDeps): WebSessionApplication {
  const { engine, memory } = deps;
  const kindOf = deps.attachmentKind ?? (() => 'file' as const);
  let stopped = false;

  return {
    recordMessage(message) {
      memory.messages.set(`${message.convId}:${message.serverId}`, message);
      if (memory.messages.size > WEB_SESSION_LIMITS.messages) memory.messages.delete(memory.messages.keys().next().value!);
    },
    snapshot(convId) {
      const sent: ChatViewMessage[] = [...memory.messages.values()]
        .filter((m) => convId === undefined || m.convId === convId)
        .map((m) => ({
          key: m.clientMsgId ?? `${m.convId}:${m.serverId}`, convId: m.convId, seq: m.serverId, sender: m.sender, body: m.body, ts: m.ts, state: 'sent',
          attachment: m.attachment ? { mediaId: m.attachment.mediaId, name: m.attachment.name, size: m.attachment.size, kind: kindOf(m.attachment.mime) } : null,
        }));
      const pending: ChatViewMessage[] = [...engine.outbox.values()]
        .filter((m) => convId === undefined || m.convId === convId)
        .map((m) => ({ key: m.clientMsgId, convId: m.convId, seq: null, sender: deps.user, body: m.body, ts: m.ts, state: m.state === 'failed' ? 'failed' : 'pending', attachment: null }));
      const { state, node } = deps.connection();
      return {
        state,
        user: deps.user,
        server: deps.server,
        node,
        conversations: [...engine.convs.keys()].slice(0, WEB_SESSION_LIMITS.snapshotConversations).sort((a, b) => a - b),
        messages: [...sent.slice(-(WEB_SESSION_LIMITS.snapshotMessages - pending.length)), ...pending],
      };
    },
    async send(input) {
      if (stopped) throw new WebSessionError('closed', 'Session closed. Sign in again.');
      const existing = memory.requests.get(input.requestKey);
      if (existing) {
        if (existing.convId !== input.convId || existing.body !== input.body) throw new WebSessionError('conflict', 'Request key already used for different text.');
        return existing.id;
      }
      if (!engine.convs.has(input.convId)) throw new WebSessionError('unknown-conversation', 'Unknown conversation.');
      if (engine.outbox.size >= WEB_SESSION_LIMITS.outbox || memory.requests.size >= WEB_SESSION_LIMITS.requestKeys) {
        throw new WebSessionError('capacity', 'Session capacity reached. Wait for sends, or sign out and back in.');
      }
      const id = deps.clock.next();
      memory.requests.set(input.requestKey, { id, convId: input.convId, body: input.body });
      await engine.queueSend({ clientMsgId: id, convId: input.convId, body: input.body, ts: Number(id) });
      return id;
    },
    retry(id) {
      return !stopped && engine.retry(id);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      deps.stop();
    },
  };
}

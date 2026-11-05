import { randomUUID } from 'node:crypto';
import { createChatClient, type ChatClient, type ClientOptions, type ConnState } from '../../src/chat/client';
import { createClientIdClock } from '../../src/chat/application/client-id';
import { createEngine } from '../../src/chat/engine';
import { ChatServer, ChatUser, chatSend } from '../../src/shared/ipc/channels/chat';
import type { StoredMessage } from '../../src/shared/ipc/dal';
import type { WebChatSnapshot, WebMessage } from '../../src/shared/web-chat';

export function createWebChatSession(
  input: { user: string; server: string },
  deps: { createClient?: (options: ClientOptions) => ChatClient; now?: () => number } = {},
) {
  const user = ChatUser.parse(input.user);
  const server = ChatServer.parse(input.server);
  const split = server.lastIndexOf(':');
  const host = server.slice(0, split).toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  const clock = createClientIdClock({ now: deps.now });
  const messages = new Map<string, StoredMessage>();
  const requests = new Map<string, { id: string; convId: number; body: string }>();
  let state: ConnState = 'offline';
  let node: string | null = null;
  let stopped = false;
  const engine = createEngine({
    user,
    send: (type, payload) => { client.send(type, payload); },
    persistMessage: (message) => {
      messages.set(`${message.convId}:${message.seq}`, message);
      if (messages.size > 2000) messages.delete(messages.keys().next().value!);
    },
    persistState: () => {},
    changed: () => {},
    phase: (phase) => { state = phase; },
    observeServerTs: (ts) => clock.observe(ts),
  });
  const client: ChatClient = (deps.createClient ?? createChatClient)({
    user, device: `web-${randomUUID()}`, host, port: Number(server.slice(split + 1)), engine,
    onState: (next, nextNode) => { state = next; node = nextNode; },
  });
  client.start();

  return {
    snapshot(convId?: number): WebChatSnapshot {
      const sent: WebMessage[] = [...messages.values()]
        .filter((m) => convId === undefined || m.convId === convId)
        .map((m) => ({ key: m.clientMsgId ?? `${m.convId}:${m.seq}`, convId: m.convId, seq: m.seq, sender: m.sender, body: m.body, ts: m.ts, state: 'sent', attachment: m.attachment?.name ?? null }));
      const pending: WebMessage[] = [...engine.outbox.values()]
        .filter((m) => convId === undefined || m.convId === convId)
        .map((m) => ({ key: m.clientMsgId, convId: m.convId, seq: null, sender: user, body: m.body, ts: m.ts, state: m.state === 'failed' ? 'failed' : 'pending', attachment: null }));
      return { state, user, server, node, conversations: [...engine.convs.keys()].slice(0, 200).sort((a, b) => a - b), messages: [...sent.slice(-(300 - pending.length)), ...pending] };
    },
    async send(raw: { convId: number; body: string; requestKey: string }): Promise<string> {
      if (stopped) throw new Error('Session closed. Sign in again.');
      const req = chatSend.request.parse(raw);
      const existing = requests.get(req.requestKey);
      if (existing) {
        if (existing.convId !== req.convId || existing.body !== req.body) throw new Error('Request key already used for different text.');
        return existing.id;
      }
      if (!engine.convs.has(req.convId)) throw new Error('Unknown conversation.');
      if (engine.outbox.size >= 200 || requests.size >= 1000) throw new Error('Session capacity reached. Wait for sends, or sign out and back in.');
      const id = clock.next();
      requests.set(req.requestKey, { id, convId: req.convId, body: req.body });
      await engine.queueSend({ clientMsgId: id, convId: req.convId, body: req.body, ts: Number(id) });
      return id;
    },
    retry(id: string): boolean { return !stopped && engine.retry(id); },
    stop(): void {
      if (stopped) return;
      stopped = true;
      engine.onDisconnected();
      client?.stop();
    },
  };
}

export type WebChatSession = ReturnType<typeof createWebChatSession>;

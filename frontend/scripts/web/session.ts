import { randomUUID } from 'node:crypto';
import { createChatClient, type ChatClient, type ClientOptions, type ConnState } from '../../src/chat/adapters/server/client';
import { createClientIdClock } from '../../src/chat/application/client-id';
import { createWebSessionApplication } from '../../src/chat/application/web-session';
import type { WebRequestRecord } from '../../src/chat/application/web-session-ports';
import { createEngine } from '../../src/chat/adapters/server/engine';
import { ChatServer, ChatUser, chatSend } from '../../src/shared/ipc/channels/chat';
import type { StoredMessage } from '../../src/shared/ipc/dal';
import type { WebChatSnapshot } from '../../src/shared/web-chat';

/** Adapter: validates input, owns the transport and wires the engine into the browser session policy. */
export function createWebChatSession(
  input: { user: string; server: string },
  deps: { createClient?: (options: ClientOptions) => ChatClient; now?: () => number } = {},
) {
  const user = ChatUser.parse(input.user);
  const server = ChatServer.parse(input.server);
  const split = server.lastIndexOf(':');
  const host = server.slice(0, split).toLowerCase() === '[::1]' ? '::1' : '127.0.0.1';
  const clock = createClientIdClock({ now: deps.now });
  let state: ConnState = 'offline';
  let node: string | null = null;
  const engine = createEngine({
    user,
    send: (type, payload) => { client.send(type, payload); },
    persistMessage: (message) => { session.recordMessage(message); },
    persistState: () => {},
    changed: () => {},
    phase: (phase) => { state = phase; },
    observeServerTs: (ts) => clock.observe(ts),
  });
  const client: ChatClient = (deps.createClient ?? createChatClient)({
    user, device: `web-${randomUUID()}`, host, port: Number(server.slice(split + 1)), engine,
    onState: (next, nextNode) => { state = next; node = nextNode; },
  });
  const session = createWebSessionApplication({
    user,
    server,
    engine,
    clock,
    memory: { messages: new Map<string, StoredMessage>(), requests: new Map<string, WebRequestRecord>() },
    connection: () => ({ state, node }),
    stop: () => {
      engine.onDisconnected();
      client.stop();
    },
  });
  client.start();

  return {
    snapshot(convId?: number): WebChatSnapshot { return session.snapshot(convId); },
    send(raw: { convId: number; body: string; requestKey: string }): Promise<string> {
      return session.send(chatSend.request.parse(raw));
    },
    retry(id: string): boolean { return session.retry(id); },
    stop(): void { session.stop(); },
  };
}

export type WebChatSession = ReturnType<typeof createWebChatSession>;

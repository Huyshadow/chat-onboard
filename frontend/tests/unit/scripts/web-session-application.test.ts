import { describe, expect, it } from 'vitest';
import { createWebSessionApplication, WEB_SESSION_LIMITS, WebSessionError } from '../../../src/chat/application/session/web-session';
import type { WebSessionDeps, WebSessionEngine } from '../../../src/chat/application/session/web-session-ports';
import type { ConvState, StoredMessage } from '../../../src/shared/domain/chat-domain';
import type { OutboxEntry } from '../../../src/chat/application/engine/persistence';
import { WebChatSnapshot } from '../../../src/shared/web-chat';
import type { ChatViewState } from '../../../src/shared/domain/chat-view';

function conv(): ConvState {
  return { cursor: 0, lastSeq: 0, readSeq: 0 };
}

function message(seq: number, extra: Partial<StoredMessage> = {}): StoredMessage {
  return { convId: 1, serverId: seq, serverMsgId: `s${seq}`, sender: 'bob', body: `message ${seq}`, ts: seq, ...extra };
}

function fixture(options: { convs?: number[] } = {}) {
  const convs = new Map<number, ConvState>((options.convs ?? [1]).map((id) => [id, conv()]));
  const outbox = new Map<string, OutboxEntry>();
  const queued: Omit<OutboxEntry, 'state'>[] = [];
  const retried: string[] = [];
  const stops = { count: 0 };
  const clockCalls = { count: 0 };
  const view = { state: 'online' as ChatViewState, node: 'cs-test' as string | null };
  const engine: WebSessionEngine = {
    convs,
    outbox,
    submit: (entry) => {
      queued.push(entry);
      outbox.set(entry.clientMsgId, { ...entry, state: 'pending' });
      return Promise.resolve(true);
    },
    retry: (id) => {
      retried.push(id);
      const entry = outbox.get(id);
      if (entry?.state !== 'failed') return false;
      outbox.set(id, { ...entry, state: 'pending' });
      return true;
    },
  };
  const memory = { messages: new Map<string, StoredMessage>(), requests: new Map<string, { id: string; convId: number; body: string }>() };
  let next = 1_700_000_000_000;
  const deps: WebSessionDeps = {
    user: 'alice',
    server: 'localhost:7001',
    engine,
    clock: { next: () => { clockCalls.count++; return String(next++); } },
    memory,
    connection: () => view,
    stop: () => { stops.count++; },
  };
  const app = createWebSessionApplication(deps);
  const request = (extra: Partial<{ convId: number; body: string; requestKey: string }> = {}) => ({ convId: 1, body: 'ping', requestKey: crypto.randomUUID(), ...extra });
  const fail = (id: string) => { const e = outbox.get(id)!; outbox.set(id, { ...e, state: 'failed' }); };
  return { app, engine, outbox, queued, retried, stops, clockCalls, memory, view, request, fail };
}

describe('web session application', () => {
  it('queues a send once per request key and reuses its id for the same payload', async () => {
    const f = fixture();
    const req = f.request();
    const id = await f.app.send(req);
    expect(await f.app.send(req)).toBe(id);
    expect(f.queued).toEqual([{ clientMsgId: id, convId: 1, body: 'ping', ts: Number(id) }]);
    expect(f.clockCalls.count).toBe(1);
  });

  it('rejects a reused key with a different body or conversation without queueing', async () => {
    const f = fixture({ convs: [1, 2] });
    const req = f.request();
    await f.app.send(req);
    await expect(f.app.send({ ...req, body: 'different' })).rejects.toMatchObject({ code: 'conflict', message: 'Request key already used for different text.' });
    await expect(f.app.send({ ...req, convId: 2 })).rejects.toMatchObject({ code: 'conflict' });
    expect(f.queued).toHaveLength(1);
  });

  it('checks the key before the conversation, so an accepted key stays reusable', async () => {
    const f = fixture();
    const req = f.request();
    const id = await f.app.send(req);
    f.engine.convs.clear();
    expect(await f.app.send(req)).toBe(id);
  });

  it('rejects an unknown conversation without minting an id or remembering the key', async () => {
    const f = fixture();
    const req = f.request({ convId: 999 });
    await expect(f.app.send(req)).rejects.toMatchObject({ code: 'unknown-conversation', message: 'Unknown conversation.' });
    expect(f.clockCalls.count).toBe(0);
    expect(f.memory.requests.size).toBe(0);
  });

  it('refuses sends and retries once stopped, and stops the host exactly once', async () => {
    const f = fixture();
    const id = await f.app.send(f.request());
    f.fail(id);
    f.app.stop();
    f.app.stop();
    expect(f.stops.count).toBe(1);
    await expect(f.app.send(f.request())).rejects.toMatchObject({ code: 'closed', message: 'Session closed. Sign in again.' });
    expect(f.app.retry(id)).toBe(false);
    expect(f.retried).toEqual([]);
  });

  it('refuses even a known key after stop', async () => {
    const f = fixture();
    const req = f.request();
    await f.app.send(req);
    f.app.stop();
    await expect(f.app.send(req)).rejects.toBeInstanceOf(WebSessionError);
  });

  it('retries through the engine and reports whether it accepted', async () => {
    const f = fixture();
    const id = await f.app.send(f.request());
    expect(f.app.retry(id)).toBe(false);
    f.fail(id);
    expect(f.app.retry(id)).toBe(true);
  });

  it('admits 200 outbox entries, counts failed ones, and refuses the 201st', async () => {
    const f = fixture();
    const first = f.request();
    const id = await f.app.send(first);
    f.fail(id);
    for (let i = 1; i < WEB_SESSION_LIMITS.outbox; i++) await f.app.send(f.request());
    expect(f.outbox.size).toBe(200);
    await expect(f.app.send(f.request())).rejects.toMatchObject({ code: 'capacity', message: 'Session capacity reached. Wait for sends, or sign out and back in.' });
    expect(await f.app.send(first)).toBe(id);
    expect(f.queued).toHaveLength(200);
  });

  it('admits 1000 request keys even after sends leave the outbox, then refuses new keys but not known ones', async () => {
    const f = fixture();
    const first = f.request();
    const id = await f.app.send(first);
    f.outbox.clear();
    for (let i = 1; i < WEB_SESSION_LIMITS.requestKeys; i++) {
      await f.app.send(f.request());
      f.outbox.clear();
    }
    expect(f.memory.requests.size).toBe(1000);
    await expect(f.app.send(f.request())).rejects.toMatchObject({ code: 'capacity' });
    expect(await f.app.send(first)).toBe(id);
  });

  it('retains the newest 2000 messages and evicts the oldest first', () => {
    const f = fixture();
    for (let seq = 1; seq <= 2100; seq++) f.app.recordMessage(message(seq));
    expect(f.memory.messages.size).toBe(2000);
    expect(f.memory.messages.has('1:100')).toBe(false);
    expect(f.memory.messages.has('1:101')).toBe(true);
    expect(f.memory.messages.has('1:2100')).toBe(true);
  });

  it('replacing a stored message keeps its place instead of evicting a neighbour', () => {
    const f = fixture();
    for (let seq = 1; seq <= 2000; seq++) f.app.recordMessage(message(seq));
    f.app.recordMessage(message(5, { body: 'edited' }));
    expect(f.memory.messages.size).toBe(2000);
    expect(f.memory.messages.get('1:5')?.body).toBe('edited');
    expect(f.memory.messages.has('1:1')).toBe(true);
  });

  it('snapshots identity, connection and sorted conversations capped at 200', () => {
    const f = fixture({ convs: Array.from({ length: 250 }, (_, i) => 250 - i) });
    f.view.state = 'syncing';
    f.view.node = null;
    const snapshot = f.app.snapshot();
    expect(snapshot).toMatchObject({ state: 'syncing', user: 'alice', server: 'localhost:7001', node: null });
    expect(snapshot.conversations).toHaveLength(200);
    expect(snapshot.conversations).toEqual([...snapshot.conversations].sort((a, b) => a - b));
  });

  it('maps stored and pending messages, filtering by conversation', async () => {
    const f = fixture({ convs: [1, 2] });
    f.app.recordMessage(message(1, { clientMsgId: 'mine', sender: 'alice', attachment: { mediaId: 'm', name: 'cat.png', size: 1, mime: 'image/png', sha256: 'x' } }));
    f.app.recordMessage(message(2, { convId: 2, body: 'other conversation' }));
    const sent = await f.app.send(f.request());
    const id2 = await f.app.send(f.request({ convId: 2, body: 'two' }));
    f.fail(id2);
    expect(f.app.snapshot(1).messages).toEqual([
      { key: 'mine', convId: 1, seq: 1, sender: 'alice', body: 'message 1', ts: 1, state: 'sent', attachment: { mediaId: 'm', name: 'cat.png', size: 1, kind: 'file' } },
      { key: sent, convId: 1, seq: null, sender: 'alice', body: 'ping', ts: Number(sent), state: 'pending', attachment: null },
    ]);
    expect(f.app.snapshot(2).messages.map((m) => [m.key, m.state])).toEqual([['2:2', 'sent'], [id2, 'failed']]);
    expect(f.app.snapshot().messages).toHaveLength(4);
  });

  it('keeps pending sends visible and bounds a large catch-up to 300 messages', async () => {
    const f = fixture();
    for (let seq = 1; seq <= 2100; seq++) f.app.recordMessage(message(seq));
    await f.app.send(f.request());
    const snapshot = f.app.snapshot();
    expect(snapshot.messages).toHaveLength(WEB_SESSION_LIMITS.snapshotMessages);
    expect(snapshot.messages.at(-1)?.state).toBe('pending');
    expect(snapshot.messages.some((m) => m.body === 'message 1')).toBe(false);
    expect(snapshot.messages[0]?.body).toBe('message 1802');
  });

  it('produces snapshots that satisfy the boundary schema', async () => {
    const f = fixture();
    f.app.recordMessage(message(1));
    await f.app.send(f.request());
    expect(WebChatSnapshot.safeParse(f.app.snapshot()).success).toBe(true);
  });
});

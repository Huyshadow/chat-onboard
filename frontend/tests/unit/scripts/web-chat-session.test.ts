import { describe, expect, it } from 'vitest';
import type { ClientOptions } from '../../../src/chat/adapters/server/client';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { WebChatAction } from '../../../scripts/web/actions';
import { createWebChatSession } from '../../../scripts/web/session';

function setup() {
  let options: ClientOptions;
  let stops = 0;
  const sent: { type: FrameType; payload: unknown }[] = [];
  const session = createWebChatSession({ user: 'alice', server: 'localhost:7001' }, {
    now: () => 1_700_000_000_000,
    createClient: (opts) => {
      options = opts;
      return {
        start: () => {
          opts.onState('syncing', 'cs-test');
          opts.engine.onConnected();
          opts.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 0, read_seq: 0, unread: 0 }] });
        },
        stop: () => { stops++; },
        reconnectNow: () => {},
        send: (type, payload) => { sent.push({ type, payload }); return true; },
      };
    },
  });
  const ack = (id: string, seq: number) => options.engine.handle(FrameType.Ack, { client_msg_id: id, server_msg_id: `s${seq}`, conv_id: 1, seq, ts: 1_700_000_000_000 });
  const request = () => ({ convId: 1, body: 'ping from web', requestKey: crypto.randomUUID() });
  return { session, sent, options: () => options!, stops: () => stops, ack, request };
}

describe('browser chat session', () => {
  it('uses the existing engine for catch-up, ACK and peer delivery', async () => {
    const { session, sent, options, ack, request } = setup();
    expect(session.snapshot().state).toBe('online');
    const id = await session.send(request());
    expect(sent.at(-1)).toEqual({ type: FrameType.Send, payload: { conv_id: 1, client_msg_id: id, body: 'ping from web' } });
    expect(session.snapshot().messages[0]?.state).toBe('pending');
    ack(id, 1);
    options().engine.handle(FrameType.Deliver, { conv_id: 1, seq: 2, server_msg_id: 's2', sender: 'bob', body: 'pong from app', ts: 2 });
    expect(session.snapshot().messages.map((m) => [m.body, m.sender, m.state])).toEqual([
      ['ping from web', 'alice', 'sent'], ['pong from app', 'bob', 'sent'],
    ]);
    session.stop();
  });

  it('reuses request keys after ACK and refuses changed payloads', async () => {
    const { session, sent, ack, request } = setup();
    const req = request();
    const id = await session.send(req);
    ack(id, 1);
    expect(await session.send(req)).toBe(id);
    await expect(session.send({ ...req, body: 'different' })).rejects.toThrow('different');
    expect(sent.filter((m) => m.type === FrameType.Send)).toHaveLength(1);
    session.stop();
  });

  it('refuses unknown conversations and stops idempotently', async () => {
    const { session, stops, request } = setup();
    await expect(session.send({ ...request(), convId: 999 })).rejects.toThrow('conversation');
    session.stop();
    session.stop();
    expect(stops()).toBe(1);
    await expect(session.send(request())).rejects.toThrow('closed');
  });

  it('exposes failed messages and retries through the engine', async () => {
    const { session, options, sent, request } = setup();
    const id = await session.send(request());
    options().engine.handle(FrameType.Error, { code: 'forbidden', ref: id });
    expect(session.snapshot().messages[0]?.state).toBe('failed');
    expect(session.retry(id)).toBe(true);
    expect(sent.filter((m) => m.type === FrameType.Send)).toHaveLength(2);
    session.stop();
  });

  it('refuses a 201st pending send without forgetting accepted requests', async () => {
    const { session, request } = setup();
    const first = request();
    const id = await session.send(first);
    for (let i = 1; i < 200; i++) await session.send(request());
    await expect(session.send(request())).rejects.toThrow('capacity');
    expect(await session.send(first)).toBe(id);
    session.stop();
  });

  it('refuses new request keys after 1000 accepted keys, retaining ACKed dedupe', async () => {
    const { session, request, ack } = setup();
    const first = request();
    const id = await session.send(first);
    ack(id, 1);
    for (let i = 2; i <= 1000; i++) ack(await session.send(request()), i);
    await expect(session.send(request())).rejects.toThrow('capacity');
    expect(await session.send(first)).toBe(id);
    session.stop();
  });

  it('bounds snapshots after a large catch-up and keeps pending sends visible', async () => {
    const { session, options, request } = setup();
    for (let seq = 1; seq <= 2100; seq++) {
      options().engine.handle(FrameType.Deliver, { conv_id: 1, seq, server_msg_id: `s${seq}`, sender: 'bob', body: `message ${seq}`, ts: seq });
    }
    await session.send(request());
    const snapshot = session.snapshot();
    expect(snapshot.messages).toHaveLength(300);
    expect(snapshot.messages.at(-1)?.state).toBe('pending');
    expect(snapshot.messages.some((m) => m.body === 'message 1')).toBe(false);
    session.stop();
  });
});

describe('browser chat actions', () => {
  it('accepts loopback servers and refuses remote servers and empty text', () => {
    expect(WebChatAction.safeParse({ type: 'configure', user: 'alice', server: 'localhost:7001' }).success).toBe(true);
    expect(WebChatAction.safeParse({ type: 'configure', user: 'alice', server: 'example.com:7001' }).success).toBe(false);
    expect(WebChatAction.safeParse({ type: 'send', convId: 1, body: ' ', requestKey: crypto.randomUUID() }).success).toBe(false);
  });
});

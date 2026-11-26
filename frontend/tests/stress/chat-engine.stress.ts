import { describe, expect, it } from 'vitest';
import { createEngine, type Engine } from '../../src/chat/adapters/server/engine';
import type { ConvState, OutboxEntry, StoredMessage } from '../../src/shared/domain/chat-domain';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { SYNC_PAGE_SIZE } from '../../src/chat/adapters/server/protocol';
import { createServer, rng, type ServerMsg } from '../helpers/chat-model-server';

// A seeded simulation of the chat engine against a model of backend's CS: a Log with holes, dedupe by
// client_msg_id, ERROR{retry} on SEND and SYNC, other users posting, dropped connections and crashes that
// rebuild the engine from what was "on disk". After every run the system is let settle and the invariants
// that matter to a user are checked: nothing missing, nothing duplicated, nothing out of order, no loops.

function simulate(seed: number, steps: number) {
  const random = rng(seed);
  const server = createServer(random, { holeRate: 0.05, sendRetryRate: 0.1, syncErrorRate: 0.03 });
  const disk: StoredMessage[] = [];
  let snapshot: { outbox: OutboxEntry[]; convs: Record<number, { lastSeq: number; readSeq: number }> } = { outbox: [], convs: {} };
  let timers: { fn: () => void; cancelled: boolean }[] = [];
  let framesToServer = 0;
  let syncs = 0;
  let engine!: Engine;
  let link = { up: false };

  function build(convs?: Map<number, ConvState>, outbox?: Map<string, OutboxEntry>) {
    const l = { up: false };
    link = l;
    engine = createEngine(
      {
        user: 'bob',
        send: (type, payload) => {
          if (!l.up) return;
          framesToServer++;
          if (type === FrameType.Sync) syncs++;
          server.receive(type, payload as Record<string, unknown>);
        },
        persistMessage: (m) => void disk.push({ ...m }),
        persistState: () => {
          snapshot = {
            outbox: [...engine.outbox.values()].map((e) => ({ ...e })),
            convs: Object.fromEntries([...engine.convs].map(([id, c]) => [id, { lastSeq: c.lastSeq, readSeq: c.readSeq }])),
          };
          return undefined;
        },
        changed: () => undefined,
        phase: () => undefined,
        schedule: (fn) => {
          const t = { fn, cancelled: false };
          timers.push(t);
          return () => (t.cancelled = true);
        },
        random,
      },
      convs || outbox ? { ...(convs && { convs }), ...(outbox && { outbox }) } : undefined,
    );
  }

  /** What a restart rebuilds: cursors walked contiguously from 1 over the persisted seqs, outbox as saved. */
  function crashAndRestart() {
    link.up = false;
    server.disconnect();
    timers = [];
    const convs = new Map<number, ConvState>();
    for (const [id, meta] of Object.entries(snapshot.convs)) convs.set(Number(id), { cursor: 0, lastSeq: meta.lastSeq, readSeq: meta.readSeq, above: new Set() });
    const persisted = new Map<number, Set<number>>();
    for (const m of disk) {
      let c = convs.get(m.convId);
      if (!c) {
        c = { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() };
        convs.set(m.convId, c);
      }
      const seqs = persisted.get(m.convId) ?? new Set<number>();
      seqs.add(m.serverId);
      persisted.set(m.convId, seqs);
    }
    for (const [id, c] of convs) {
      const seqs = persisted.get(id);
      while (seqs?.has(c.cursor + 1)) c.cursor++;
      c.lastSeq = Math.max(c.lastSeq, c.cursor);
    }
    build(convs, new Map(snapshot.outbox.map((e) => [e.clientMsgId, { ...e }])));
  }

  function connect() {
    if (link.up) return;
    server.connect();
    link.up = true;
    engine.onConnected();
  }

  function disconnect() {
    if (!link.up) return;
    link.up = false;
    server.disconnect();
    engine.onDisconnected();
  }

  function fireTimers() {
    const due = timers.splice(0);
    for (const t of due) if (!t.cancelled) t.fn();
    return due.length;
  }

  build();
  const sent: { id: string; conv: number; body: string }[] = [];
  let next = 0;
  for (let step = 0; step < steps; step++) {
    const r = random();
    const conv = 1 + Math.floor(random() * 5);
    if (r < 0.25) {
      const id = `c${seed}-${next++}`;
      const body = `mine ${id}`;
      sent.push({ id, conv, body });
      void engine.queueSend({ clientMsgId: id, convId: conv, body, ts: next });
    } else if (r < 0.5) server.post(conv, `theirs ${step}`);
    else if (r < 0.8) server.deliver(engine, 1 + Math.floor(random() * 20));
    else if (r < 0.86) fireTimers();
    else if (r < 0.9) engine.markRead(conv);
    else if (r < 0.95) disconnect();
    else if (r < 0.975) connect();
    else crashAndRestart();
  }

  // Settle: a clean link and a well-behaved server, then run until nothing is left to do.
  server.chaos.sendRetryRate = 0;
  server.chaos.syncErrorRate = 0;
  server.chaos.holeRate = 0;
  connect();
  let rounds = 0;
  while ((server.pendingFrames() > 0 || timers.some((t) => !t.cancelled)) && rounds < 10_000) {
    server.deliver(engine, 1_000);
    fireTimers();
    rounds++;
  }
  return { server, engine, sent, rounds, framesToServer, syncs, disk };
}

describe('stress: chat engine against a chaotic server', () => {
  const SEEDS = Array.from({ length: Number(process.env.STRESS_SEEDS ?? 40) }, (_, i) => i + 1);

  it.each(SEEDS)('seed %i converges: every message once, in order, nothing stuck', (seed) => {
    const { server, engine, sent, rounds, syncs, disk } = simulate(seed, 3_000);
    expect(rounds).toBeLessThan(10_000);

    for (const [conv, log] of server.logs) {
      const c = engine.convs.get(conv)!;
      expect(c.cursor, `conv ${conv} cursor`).toBe(server.last.get(conv));
      expect(c.above.size, `conv ${conv} above`).toBe(0);
      const stored = new Map<number, string>();
      for (const m of disk) if (m.convId === conv) stored.set(m.serverId, m.body);
      for (const m of log) expect(stored.get(m.server_id), `conv ${conv} seq ${m.server_id}`).toBe(m.body);
      for (const seq of stored.keys()) expect(log.some((m) => m.server_id === seq), `conv ${conv} invented seq ${seq}`).toBe(true);
    }

    expect([...engine.outbox.values()].filter((e) => e.state !== 'failed')).toEqual([]);
    const byId = new Map<string, ServerMsg[]>();
    for (const log of server.logs.values()) for (const m of log) if (m.clientMsgId) byId.set(m.clientMsgId, [...(byId.get(m.clientMsgId) ?? []), m]);
    for (const s of sent) expect(byId.get(s.id)?.length ?? 0, `send ${s.id} landed once`).toBe(1);

    for (const conv of server.logs.keys()) {
      const order = server.logs.get(conv)!.filter((m) => m.clientMsgId).map((m) => m.clientMsgId);
      expect(order, `conv ${conv} keeps send order`).toEqual(sent.filter((s) => s.conv === conv).map((s) => s.id));
    }

    const totalMessages = [...server.logs.values()].reduce((n, l) => n + l.length, 0);
    expect(syncs, 'no SYNC loop').toBeLessThan(totalMessages + 2_000);
  });

  it('a 50 000-message history with holes every few seqs syncs in bounded pages', () => {
    const random = rng(99);
    const server = createServer(random, { holeRate: 0.3, sendRetryRate: 0, syncErrorRate: 0 });
    for (let i = 0; i < 50_000; i++) server.post(1, `m${i}`);
    let syncs = 0;
    const engine: Engine = createEngine({
      user: 'bob',
      send: (type, payload) => {
        if (type === FrameType.Sync) syncs++;
        server.receive(type, payload as Record<string, unknown>);
      },
      persistMessage: () => undefined,
      persistState: () => undefined,
      changed: () => undefined,
      phase: () => undefined,
    });
    server.connect();
    engine.onConnected();
    const started = performance.now();
    while (server.pendingFrames() > 0) server.deliver(engine, 10_000);
    const ms = performance.now() - started;
    expect(engine.convs.get(1)!.cursor).toBe(server.last.get(1));
    expect(syncs).toBeLessThanOrEqual(Math.ceil(50_000 / SYNC_PAGE_SIZE) + 1);
    expect(ms).toBeLessThan(5_000);
  });
});

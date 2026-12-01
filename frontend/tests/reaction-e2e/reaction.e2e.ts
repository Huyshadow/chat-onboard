// Multi-react end to end (MR-1): the shipped client code (protocol client over TCP, react link, react engine,
// session composition) against a real CS + core on Postgres and Redis. Run with scripts/reaction-e2e.sh.
//
// One test per axis the design is judged on: concurrency, time/order, speed, reliability. The server's own event
// log, read by a probe device over EVENT_SYNC, is the truth every device must end on.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatClientCore, type ChatClient } from '../../src/chat/adapters/server/client-core';
import type { Engine } from '../../src/chat/adapters/server/engine';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { nodeConnect } from '../../src/chat/adapters/server/node-socket';
import type { InboundFrame } from '../../src/chat/adapters/server/protocol';
import { KR1, type ReactRow, type ServerEvent } from '../../src/chat/application/frame-contract';
import type { FrameEngine } from '../../src/chat/application/frames';
import { createSessionFrames } from '../../src/chat/frames-wiring';
import { realScheduler } from '../../src/platform/scheduler';

const [HOST, PORT] = (process.env.REACTION_CS ?? '127.0.0.1:17301').split(':') as [string, string];
const CONV = 2; // seeded group: alice, bob, carol
const REACTS = [1, 2, 3, 4, 5, 6].map((n) => `00000000-0000-7000-8000-00000000000${n}`);
const report: Record<string, unknown> = {};

interface Device {
  name: string;
  frames: FrameEngine;
  client: ChatClient;
  online: () => boolean;
  send(body: string): Promise<{ seq: number; eventSeq: number }>;
  stop(): void;
  start(): Promise<void>;
}

let counter = 0;

async function openDevice(user: string, device: string): Promise<Device> {
  const acks = new Map<string, (a: { server_id: number; event_seq?: number }) => void>();
  const resend = new Map<string, () => void>();
  const inFlight: string[] = [];
  const events: ((f: InboundFrame) => void)[] = [];
  let connected = false;
  let onReady: (() => void) | null = null;
  // The chat engine's place on the socket; this suite sends messages by hand and only needs their ACKs.
  const chat = {
    handle(...frame: InboundFrame) {
      if (frame[0] === FrameType.AckBatch) {
        if (frame[1].status) {
          const id = inFlight.shift();
          const again = id === undefined ? undefined : resend.get(id);
          if (again) setTimeout(again, Math.max(50, frame[1].retry_after_ms ?? 0));
        } else {
          for (const item of frame[1].items ?? []) {
            const index = inFlight.indexOf(item.client_msg_id);
            if (index >= 0) inFlight.splice(index, 1);
            if (item.status !== 'rejected' && item.server_id !== undefined) {
              acks.get(item.client_msg_id)?.({ server_id: item.server_id, ...(item.event_seq !== undefined && { event_seq: item.event_seq }) });
            }
          }
        }
      }
      for (const l of events) l(frame);
    },
    onConnected() {
      connected = true;
      onReady?.();
    },
    onDisconnected() {
      connected = false;
    },
  } as unknown as Engine;
  let client: ChatClient | null = null;
  const session = await createSessionFrames({
    user, device, persistence: null, now: Date.now, schedule: realScheduler, log: { warn: () => undefined },
    send: (type, payload) => client?.send(type, payload) ?? false,
  });
  session.attach(chat);
  session.addConversation(CONV);
  const c = createChatClientCore({
    servers: [{ host: HOST, port: Number(PORT) }], getToken: async () => '', user, device, engine: chat,
    connect: nodeConnect, onState: () => undefined, pingMs: 2_000, deadMs: 10_000,
  });
  client = c;
  const start = () =>
    new Promise<void>((resolve) => {
      onReady = () => {
        onReady = null;
        resolve();
      };
      c.start();
    });
  await start();
  await session.engine.ready();
  return {
    name: `${user}/${device}`,
    frames: session.engine,
    client: c,
    online: () => connected,
    send(body) {
      const id = `${device}-${++counter}-${Date.now()}`;
      return new Promise((resolve) => {
        const write = () => {
          if (c.send(FrameType.SendBatch, { conv_id: CONV, items: [{ client_msg_id: id, body }] })) inFlight.push(id);
        };
        acks.set(id, (a) => {
          acks.delete(id);
          resend.delete(id);
          resolve({ seq: a.server_id, eventSeq: a.event_seq ?? 0 });
        });
        resend.set(id, write);
        write();
      });
    },
    stop: () => c.stop(),
    start,
  };
}

/** The server's event log for the conversation, read page by page through the probe's own socket. */
async function serverLog(probe: { fetch(after: number): Promise<{ events: ServerEvent[]; high: number; more: boolean }> }) {
  const all: ServerEvent[] = [];
  for (let after = 0; ; ) {
    const page = await probe.fetch(after);
    all.push(...page.events);
    if (page.events.length === 0 || !page.more) return { events: all, high: page.high };
    after = Number(page.events.at(-1)!.event_seq);
  }
}

async function openProbe() {
  const waiting: ((f: InboundFrame) => void)[] = [];
  let ready: () => void = () => undefined;
  const engine = {
    // A member device: live DELIVER and EVENT frames reach it too; only its catch-up results answer a fetch.
    handle(...frame: InboundFrame) {
      if (frame[0] === FrameType.EventSyncResult || frame[0] === FrameType.Error) waiting.shift()?.(frame);
    },
    onConnected: () => ready(),
    onDisconnected: () => undefined,
  } as unknown as Engine;
  const c = createChatClientCore({ servers: [{ host: HOST, port: Number(PORT) }], getToken: async () => '', user: 'carol', device: 'probe', engine, connect: nodeConnect, onState: () => undefined });
  await new Promise<void>((resolve) => {
    ready = resolve;
    c.start();
  });
  return {
    client: c,
    fetch(after: number) {
      return new Promise<{ events: ServerEvent[]; high: number; more: boolean }>((resolve, reject) => {
        waiting.push((frame) => {
          if (frame[0] !== FrameType.EventSyncResult) return reject(new Error(`probe got frame ${frame[0]}`));
          const p = frame[1];
          resolve({ events: (p.events ?? []) as unknown as ServerEvent[], high: Number(p.high_water), more: p.has_more ?? false });
        });
        c.send(FrameType.EventSync, { conversation_id: String(CONV), after_event_seq: String(after), limit: 200 });
      });
    },
  };
}

/** Every member's count per react on each message, rebuilt from the server's log: what every device must show. */
function truth(events: ServerEvent[]) {
  const counts = new Map<number, Map<string, ReactRow>>();
  const revision = new Map<number, number>();
  for (const e of events) {
    if (e.kind === 'message_created' || e.is_noop) continue;
    const seq = Number(e.message_seq);
    const rows = counts.get(seq) ?? new Map<string, ReactRow>();
    counts.set(seq, rows);
    revision.set(seq, Number(e.revision));
    if (e.kind === 'reactions_cleared') {
      for (const k of [...rows.keys()]) if (rows.get(k)!.userId === e.actor_user_id) rows.delete(k);
    } else if (e.react_key !== null) {
      rows.set(`${e.actor_user_id}/${e.react_key}`, { userId: e.actor_user_id, reactKey: e.react_key, count: Number(e.count) });
    }
  }
  const out = new Map<number, { rows: ReactRow[]; revision: number }>();
  for (const [seq, rows] of counts) {
    const sorted = [...rows.values()].sort((a, b) => (a.userId === b.userId ? (a.reactKey < b.reactKey ? -1 : 1) : a.userId < b.userId ? -1 : 1));
    out.set(seq, { rows: sorted, revision: revision.get(seq) ?? 0 });
  }
  return out;
}

const countOf = (d: Device, seq: number, userId: string, reactKey: string) =>
  d.frames.reactsOf(String(CONV), seq)?.rows.find((r) => r.userId === userId && r.reactKey === reactKey)?.count ?? 0;

async function until(what: string, cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Fails with what each side shows instead of hanging the test. */
async function within(p: Promise<void>, what: string, d: Device, seq: number, ms = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still ${JSON.stringify(d.frames.reactsOf(String(CONV), seq))}, stats ${JSON.stringify(d.frames.stats())}`)), ms);
  });
  try {
    await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

function percentile(xs: number[], p: number) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0;
}

let devices: Device[] = [];
let probe: Awaited<ReturnType<typeof openProbe>>;
const byName = (n: string) => devices.find((d) => d.name === n)!;

async function quiesce() {
  await Promise.all(devices.filter((d) => d.online()).map((d) => d.frames.quiesce()));
}

/** Every online device shows the server's counts on every message the server has a react event for. */
async function expectConverged(label: string) {
  await quiesce();
  const log = await serverLog(probe);
  const want = truth(log.events);
  for (const d of devices.filter((x) => x.online())) {
    await until(`${d.name} to reach event ${log.high} (${label})`, () => d.frames.stats().eventCursor >= log.high);
    for (const [seq, w] of want) {
      const v = d.frames.reactsOf(String(CONV), seq);
      expect({ device: d.name, seq, rows: v?.rows ?? [], revision: v?.revision ?? 0, pending: v?.pending ?? false })
        .toEqual({ device: d.name, seq, ...w, pending: false });
    }
  }
  return log;
}

beforeAll(async () => {
  probe = await openProbe();
  const names: [string, string][] = [['alice', 'phone'], ['alice', 'laptop'], ['bob', 'phone'], ['bob', 'laptop'], ['carol', 'phone'], ['carol', 'laptop']];
  devices = await Promise.all(names.map(([u, d]) => openDevice(u, d)));
});

afterAll(() => {
  for (const d of devices) d.stop();
  probe?.client.stop();
  const path = process.env.REACTION_REPORT;
  if (path) fs.writeFileSync(path, JSON.stringify(report, null, 2));
});

describe('multi-react against the real server', () => {
  it('concurrency: six devices tap one message at the same instant, 20 times; every tap counts once, all converge', async () => {
    const alice = byName('alice/phone');
    for (let round = 0; round < 20; round += 1) {
      const { seq } = await alice.send(`race ${round}`);
      // Two devices per user tap the same react: that user ends on 2 taps of it.
      devices.forEach((d) => d.frames.tap(String(CONV), seq, REACTS[round % REACTS.length]!));
      await quiesce();
    }
    const log = await expectConverged('concurrent taps');
    const want = truth(log.events);
    for (const { rows } of want.values()) for (const r of rows) expect(r.count).toBe(2);
    expect(want.size).toBe(20);
    report.concurrency = { rounds: 20, devices: devices.length, tapsPerMessage: devices.length };
  });

  it('nobody blocks anybody; a clear removes only my reacts, everywhere', async () => {
    const alice = byName('alice/phone');
    const bob = byName('bob/laptop');
    const { seq } = await alice.send('clear');
    const m = String(CONV);
    alice.frames.tap(m, seq, REACTS[0]!);
    bob.frames.tap(m, seq, REACTS[1]!);
    bob.frames.tap(m, seq, REACTS[0]!);
    await quiesce();
    bob.frames.clear(m, seq);
    await quiesce();
    await expectConverged('clear');
    for (const d of devices) expect(d.frames.reactsOf(m, seq)?.rows).toEqual([{ userId: 'alice', reactKey: 'like', count: 1 }]);
  });

  it('time and order: messages and react changes interleaved; the log has no hole and every cursor reaches it', async () => {
    const bob = byName('bob/phone');
    const carol = byName('carol/phone');
    const first = await bob.send('order 0');
    const sends: Promise<{ seq: number }>[] = [];
    for (let i = 1; i <= 30; i += 1) {
      sends.push(bob.send(`order ${i}`));
      // carol taps the message bob sent just before, while bob keeps sending.
      carol.frames.tap(String(CONV), first.seq + i - 1, REACTS[i % REACTS.length]!);
      await new Promise((r) => setTimeout(r, 15));
    }
    await Promise.all(sends);
    const log = await expectConverged('interleaved');
    const seqs = log.events.map((e) => Number(e.event_seq));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // 1..H, no hole, in order
    expect(log.high).toBe(seqs.length);
    report.order = { events: log.high, holes: 0, cursors: devices.map((d) => [d.name, d.frames.stats().eventCursor]) };
  });

  it('reliability: an offline device catches up on 50 changes; an op cut off mid-flight counts exactly once', async () => {
    const away = byName('carol/laptop');
    const alice = byName('alice/phone');
    const bob = byName('bob/phone');
    away.stop();
    await until('carol/laptop to go offline', () => !away.online());
    const sent: number[] = [];
    for (let i = 0; i < 10; i += 1) sent.push((await alice.send(`while away ${i}`)).seq);
    for (let i = 0; i < 50; i += 1) {
      const seq = sent[i % sent.length]!;
      const who = i % 2 === 0 ? alice : bob;
      if (i % 9 === 8) who.frames.clear(String(CONV), seq);
      else who.frames.tap(String(CONV), seq, REACTS[i % REACTS.length]!);
      if (i % 5 === 4) await quiesce();
    }
    await quiesce();

    // An op whose socket dies before its reply: the engine keeps it and resends the same op_id on reconnect.
    const cut = byName('alice/laptop');
    const target = (await alice.send('cut off')).seq;
    cut.frames.tap(String(CONV), target, REACTS[2]!);
    cut.stop();
    await cut.start();
    await away.start();
    const log = await expectConverged('offline catch-up and resend');
    const ops = log.events.filter((e) => Number(e.message_seq) === target && e.actor_device_id === 'laptop' && e.actor_user_id === 'alice');
    expect(ops.length).toBe(1);
    expect(countOf(cut, target, 'alice', 'haha')).toBe(1);
    expect(away.frames.stats().eventCursor).toBe(log.high);
    report.reliability = { offlineChanges: 50, caughtUpTo: log.high, cutOffOpEvents: ops.length };
  });

  it('speed: tap to own answer and tap to seen-by-peer under 1 s at p95', async () => {
    const alice = byName('alice/phone');
    const bob = byName('bob/phone');
    const m = String(CONV);
    const ack: number[] = [];
    const seen: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      const { seq } = await alice.send(`speed ${i}`);
      const reactId = REACTS[i % REACTS.length]!;
      const key = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'][i % REACTS.length]!;
      // Each sample is an isolated tap: past the previous one's 600 ms throttle, so it measures the network path.
      await new Promise((r) => setTimeout(r, KR1.frameOpThrottleMs));
      const t0 = performance.now();
      const peer = new Promise<void>((resolve) => {
        const off = bob.frames.onReactsChange((c) => {
          if (c.messageSeq === seq && c.view.rows.some((r) => r.userId === 'alice' && r.reactKey === key)) {
            off();
            resolve();
          }
        });
      });
      const own = new Promise<void>((resolve) => {
        const off = alice.frames.onReactsChange((c) => {
          if (c.messageSeq === seq && !c.view.pending) {
            off();
            resolve();
          }
        });
      });
      alice.frames.tap(m, seq, reactId);
      await within(own, `alice's own view of op ${i} (msg ${seq}) to settle`, alice, seq);
      ack.push(performance.now() - t0);
      await within(peer, `bob to see op ${i} (msg ${seq})`, bob, seq);
      seen.push(performance.now() - t0);
    }
    const p = (xs: number[]) => ({ p50: Math.round(percentile(xs, 50)), p95: Math.round(percentile(xs, 95)), p99: Math.round(percentile(xs, 99)) });
    report.speed = { tapToAckMs: p(ack), tapToPeerMs: p(seen), samples: ack.length };
    expect(percentile(ack, 95)).toBeLessThan(KR1.convergenceP95Ms);
    expect(percentile(seen, 95)).toBeLessThan(KR1.convergenceP95Ms);
  });

  it('spam: 20 taps/s for 3 s on one message reach the server as at most 2 ops/s; every tap is counted', async () => {
    const alice = byName('alice/phone');
    const m = String(CONV);
    const { seq } = await alice.send('spam');
    const start = Date.now();
    for (let i = 0; i < 60; i += 1) {
      alice.frames.tap(m, seq, REACTS[1]!);
      await new Promise((r) => setTimeout(r, 50));
    }
    await quiesce();
    const elapsed = (Date.now() - start) / 1000;
    const log = await expectConverged('spam');
    const ops = log.events.filter((e) => Number(e.message_seq) === seq && e.kind === 'reaction_added');
    expect(ops.length).toBeLessThanOrEqual(Math.ceil(elapsed * KR1.spamMaxReqPerSec) + 1);
    expect(alice.frames.reactsOf(m, seq)).toMatchObject({ rows: [{ userId: 'alice', reactKey: 'heart', count: 60 }], pending: false });
    report.spam = { taps: 60, seconds: Number(elapsed.toFixed(2)), opsCommitted: ops.length, finalCount: 60 };
  });
});

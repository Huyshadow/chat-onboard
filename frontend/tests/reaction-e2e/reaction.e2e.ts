// Reaction Framing end to end (RF-1): the shipped client code (protocol client over TCP, frame link, frame engine,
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
import { KR1, type FrameView, type ServerEvent } from '../../src/chat/application/frame-contract';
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
  const acks = new Map<string, (a: { seq: number; event_seq?: number }) => void>();
  const resend = new Map<string, () => void>();
  const events: ((f: InboundFrame) => void)[] = [];
  let connected = false;
  let onReady: (() => void) | null = null;
  // The chat engine's place on the socket; this suite sends messages by hand and only needs their ACKs.
  const chat = {
    handle(...frame: InboundFrame) {
      if (frame[0] === FrameType.Ack) acks.get(frame[1].client_msg_id)?.(frame[1]);
      // A refused SEND (rate_limited, retry) is resent after the wait it names, as the chat engine does.
      if (frame[0] === FrameType.Error && frame[1].ref !== undefined) {
        const again = resend.get(frame[1].ref);
        if (again) setTimeout(again, Math.max(50, (frame[1] as { retry_after_ms?: number }).retry_after_ms ?? 0));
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
        const write = () => c.send(FrameType.Send, { conv_id: CONV, client_msg_id: id, body });
        acks.set(id, (a) => {
          acks.delete(id);
          resend.delete(id);
          resolve({ seq: a.seq, eventSeq: a.event_seq ?? 0 });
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

/** The last frame event the server logged for each message: what every device must show. */
function truth(events: ServerEvent[]) {
  const last = new Map<number, { frameId: string | null; revision: number }>();
  for (const e of events) {
    if (e.kind === 'message_created') continue;
    last.set(Number(e.message_seq), { frameId: e.frame_asset_id, revision: Number(e.frame_revision) });
  }
  return last;
}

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
    timer = setTimeout(() => reject(new Error(`${what}: still ${JSON.stringify(d.frames.frameOf(String(CONV), seq))}, stats ${JSON.stringify(d.frames.stats())}`)), ms);
  });
  try {
    await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

const settled = (v: FrameView | null) => v === null || v.status !== 'pending';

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

/** Every online device shows the server's frame on every message the server has a frame event for. */
async function expectConverged(label: string) {
  await quiesce();
  const log = await serverLog(probe);
  const want = truth(log.events);
  for (const d of devices.filter((x) => x.online())) {
    await until(`${d.name} to reach event ${log.high} (${label})`, () => d.frames.stats().eventCursor >= log.high);
    for (const [seq, w] of want) {
      const v = d.frames.frameOf(String(CONV), seq);
      expect({ device: d.name, seq, frameId: v?.frameId ?? null, revision: v?.revision ?? 0 }).toEqual({ device: d.name, seq, ...w });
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

describe('Reaction Framing against the real server', () => {
  it('concurrency: six devices click one message at the same instant, 20 times; all end on the server frame', async () => {
    const alice = byName('alice/phone');
    const rounds: { applied: number; refused: number }[] = [];
    for (let round = 0; round < 20; round += 1) {
      const { seq } = await alice.send(`race ${round}`);
      await until('the message to reach every device', () => devices.every((d) => d.frames.stats().eventCursor >= 0));
      devices.forEach((d, i) => d.frames.select(String(CONV), seq, REACTS[(i + round) % REACTS.length]!));
      await quiesce();
      const views = devices.map((d) => d.frames.frameOf(String(CONV), seq));
      expect(views.every(settled)).toBe(true);
      rounds.push({ applied: views.filter((v) => v?.status === 'confirmed').length, refused: views.filter((v) => v?.status === 'failed').length });
    }
    const log = await expectConverged('concurrent clicks');
    // One owner per message: every real change on a message after its first is by that first winner's user.
    const owners = new Map<number, Set<string>>();
    for (const e of log.events) {
      if (e.kind !== 'frame_selected' || e.is_noop) continue;
      const s = owners.get(Number(e.message_seq)) ?? new Set();
      s.add(e.actor_user_id);
      owners.set(Number(e.message_seq), s);
    }
    for (const users of owners.values()) expect(users.size).toBe(1);
    report.concurrency = { rounds: rounds.length, devices: devices.length, perRound: rounds };
  });

  it('owner rule end to end: refused with the owner frame, open again once the owner removes it', async () => {
    const alice = byName('alice/phone');
    const bob = byName('bob/laptop');
    const { seq } = await alice.send('owner rule');
    const m = String(CONV);
    alice.frames.select(m, seq, REACTS[0]!);
    await quiesce();
    bob.frames.select(m, seq, REACTS[1]!);
    await quiesce();
    expect(bob.frames.frameOf(m, seq)).toMatchObject({ frameId: REACTS[0], status: 'failed' });
    alice.frames.remove(m, seq);
    await quiesce();
    bob.frames.select(m, seq, REACTS[1]!);
    await quiesce();
    expect(bob.frames.frameOf(m, seq)).toMatchObject({ frameId: REACTS[1], status: 'confirmed' });
    await expectConverged('owner rule');
  });

  it('time and order: messages and frame changes interleaved; the log has no hole and every cursor reaches it', async () => {
    const bob = byName('bob/phone');
    const carol = byName('carol/phone');
    const first = await bob.send('order 0');
    const sends: Promise<{ seq: number }>[] = [];
    for (let i = 1; i <= 30; i += 1) {
      sends.push(bob.send(`order ${i}`));
      // carol frames the message bob sent just before, while bob keeps sending.
      carol.frames.select(String(CONV), first.seq + i - 1, REACTS[i % REACTS.length]!);
      await new Promise((r) => setTimeout(r, 15));
    }
    await Promise.all(sends);
    const log = await expectConverged('interleaved');
    const seqs = log.events.map((e) => Number(e.event_seq));
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // 1..H, no hole, in order
    expect(log.high).toBe(seqs.length);
    report.order = { events: log.high, holes: 0, cursors: devices.map((d) => [d.name, d.frames.stats().eventCursor]) };
  });

  it('reliability: an offline device catches up on 50 changes; an op cut off mid-flight commits exactly once', async () => {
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
      who.frames.select(String(CONV), seq, REACTS[i % REACTS.length]!);
      if (i % 5 === 4) await quiesce();
    }
    await quiesce();

    // An op whose socket dies before its reply: the engine keeps it and resends the same op_id on reconnect.
    const cut = byName('alice/laptop');
    const target = (await alice.send('cut off')).seq;
    cut.frames.select(String(CONV), target, REACTS[2]!);
    cut.stop();
    await cut.start();
    await away.start();
    const log = await expectConverged('offline catch-up and resend');
    const ops = log.events.filter((e) => Number(e.message_seq) === target && e.actor_device_id === 'laptop' && e.actor_user_id === 'alice');
    expect(ops.length).toBe(1);
    expect(cut.frames.frameOf(String(CONV), target)).toMatchObject({ frameId: REACTS[2], status: 'confirmed' });
    expect(away.frames.stats().eventCursor).toBe(log.high);
    report.reliability = { offlineChanges: 50, caughtUpTo: log.high, cutOffOpEvents: ops.length };
  });

  it('speed: click to ACK and click to seen-by-peer under 1 s at p95; spam is coalesced to 2 ops/s', async () => {
    const alice = byName('alice/phone');
    const bob = byName('bob/phone');
    const m = String(CONV);
    const ack: number[] = [];
    const seen: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      const { seq } = await alice.send(`speed ${i}`);
      await until('bob to have the message', () => bob.frames.stats().eventCursor >= 0);
      const frameId = REACTS[i % REACTS.length]!;
      const t0 = performance.now();
      const peer = new Promise<void>((resolve) => {
        const off = bob.frames.onFrameChange((c) => {
          if (c.messageSeq === seq && c.view.frameId === frameId && c.view.status === 'confirmed') {
            off();
            resolve();
          }
        });
      });
      const own = new Promise<void>((resolve) => {
        const off = alice.frames.onFrameChange((c) => {
          if (c.messageSeq === seq && c.view.status !== 'pending') {
            off();
            resolve();
          }
        });
      });
      alice.frames.select(m, seq, frameId);
      await within(own, `alice's own view of op ${i} (msg ${seq}) to settle`, alice, seq);
      ack.push(performance.now() - t0);
      await within(peer, `bob to see op ${i} (msg ${seq})`, bob, seq);
      seen.push(performance.now() - t0);
    }
    const p = (xs: number[]) => ({ p50: Math.round(percentile(xs, 50)), p95: Math.round(percentile(xs, 95)), p99: Math.round(percentile(xs, 99)) });
    report.speed = { clickToAckMs: p(ack), clickToPeerMs: p(seen), samples: ack.length };
    expect(percentile(ack, 95)).toBeLessThan(KR1.convergenceP95Ms);
    expect(percentile(seen, 95)).toBeLessThan(KR1.convergenceP95Ms);

    // Spam: 20 taps/s for 3 s on one message. The engine sends at most one op per 600 ms; the last tap wins.
    const { seq } = await alice.send('spam');
    const before = (await serverLog(probe)).events.filter((e) => Number(e.message_seq) === seq).length;
    const start = Date.now();
    let last = '';
    for (let i = 0; i < 60; i += 1) {
      last = REACTS[i % REACTS.length]!;
      alice.frames.select(m, seq, last);
      await new Promise((r) => setTimeout(r, 50));
    }
    await quiesce();
    const elapsed = (Date.now() - start) / 1000;
    const log = await expectConverged('spam');
    const ops = log.events.filter((e) => Number(e.message_seq) === seq).length - before;
    expect(ops).toBeLessThanOrEqual(Math.ceil(elapsed * KR1.spamMaxReqPerSec) + 1);
    expect(alice.frames.frameOf(m, seq)).toMatchObject({ frameId: last, status: 'confirmed' });
    report.spam = { taps: 60, seconds: Number(elapsed.toFixed(2)), opsCommitted: ops };
  });
});

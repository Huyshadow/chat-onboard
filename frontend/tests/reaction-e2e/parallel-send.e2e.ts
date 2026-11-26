// Parallel send end to end (spec step 3): the shipped chat engine and protocol client against the real server.
// The same burst is sent one at a time (sendWindow 1, the old behaviour) and with the default window, so the
// report holds the before and after numbers. Order must hold either way: the server commits by dev_seq.
// Each frame leaves after a fixed delay (a stand-in for the network): on loopback a round trip is a few ms, so
// both modes finish in about the same time and the speed check would be a coin toss.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createChatClientCore, type ChatClient } from '../../src/chat/adapters/server/client-core';
import { createEngine } from '../../src/chat/adapters/server/engine';
import { nodeConnect } from '../../src/chat/adapters/server/node-socket';
import type { StoredMessage } from '../../src/shared/domain/chat-domain';

const [HOST, PORT] = (process.env.REACTION_CS ?? '127.0.0.1:17301').split(':') as [string, string];
const CONV = 1; // seeded direct chat: alice, bob
const BURST = 30;
const LATENCY_MS = Number(process.env.REACTION_SEND_LATENCY_MS ?? 20);

function percentile(xs: number[], p: number) {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0);
}

async function burst(device: string, sendWindow: number) {
  const queuedAt = new Map<string, number>();
  const ackedAt = new Map<string, number>();
  const stored: StoredMessage[] = [];
  let client: ChatClient | null = null;
  let online: () => void = () => undefined;
  const engine = createEngine({
    user: 'alice', sendWindow,
    // Same delay for every frame, so they still leave in the order the engine sent them.
    send: (type, payload) => void setTimeout(() => void client?.send(type, payload), LATENCY_MS),
    persistState: () => undefined,
    changed: () => undefined,
    // Own rows are saved from the ACK's pts through the inbound queue; no catch-up is needed here, and new sends do
    // not wait for it (D3), so the burst starts once connected.
    applyUpdates: async (page) => { stored.push(...page.messages); },
    difference: () => null,
    phase: (p) => { if (p === 'syncing') online(); },
    stage: (entry, stage) => { if (stage === 'acked') ackedAt.set(entry.clientMsgId, performance.now()); },
  });
  const ready = new Promise<void>((resolve) => (online = resolve));
  client = createChatClientCore({ servers: [{ host: HOST, port: Number(PORT) }], getToken: async () => '', user: 'alice', device, engine, connect: nodeConnect, onState: () => undefined });
  client.start();
  await ready;
  const ids: string[] = [];
  const start = performance.now();
  for (let i = 0; i < BURST; i += 1) {
    const id = `${device}-${Date.now()}-${i}`;
    ids.push(id);
    queuedAt.set(id, performance.now());
    void engine.queueSend({ clientMsgId: id, convId: CONV, body: `${device} ${i}`, ts: Date.now() });
  }
  const deadline = Date.now() + 60_000;
  while (ackedAt.size < BURST && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const total = performance.now() - start;
  client.stop();
  const latencies = ids.map((id) => (ackedAt.get(id) ?? Number.NaN) - queuedAt.get(id)!);
  const own = stored.filter((m) => m.clientMsgId !== undefined && ids.includes(m.clientMsgId));
  return { ids, total, latencies, own };
}

describe('parallel send against the real server', () => {
  it('a burst keeps its order and is faster with the window than one at a time', async () => {
    const serial = await burst('serial', 1);
    const parallel = await burst('parallel', 8);
    for (const run of [serial, parallel]) {
      expect(run.latencies.every(Number.isFinite)).toBe(true);
      // Stored at the seq the server gave each ACK: increasing in the order the user sent them.
      const bySeq = [...run.own].sort((a, b) => a.serverId - b.serverId).map((m) => m.clientMsgId);
      expect(bySeq).toEqual(run.ids);
    }
    const summary = (r: typeof serial) => ({ totalMs: Math.round(r.total), p50: percentile(r.latencies, 50), p95: percentile(r.latencies, 95) });
    const report = { burst: BURST, latencyMs: LATENCY_MS, oneAtATime: summary(serial), window8: summary(parallel) };
    if (process.env.REACTION_REPORT) {
      const path = process.env.REACTION_REPORT.replace(/report\.json$/, 'parallel-send.json');
      fs.writeFileSync(path, JSON.stringify(report, null, 2));
    }
    expect(parallel.total).toBeLessThan(serial.total);
  });
});

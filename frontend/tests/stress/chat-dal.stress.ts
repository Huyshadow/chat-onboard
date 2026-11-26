import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openChatPersistence } from '../../src/chat/adapters/storage/dal-store';
import { createPersistenceCoordinator } from '../../src/chat/application/persistence';
import { createEngine, type Engine } from '../../src/chat/adapters/server/engine';
import { createLogger } from '../../src/platform/logger';
import type { AnyChannel, ResultOf } from '../../src/shared/ipc/contract';
import type { PortClient } from '../../src/shared/ipc/port-client';
import { createServer, rng } from '../helpers/chat-model-server';
import { openDalLink, type DalLink } from '../helpers/dal-link';

// The engine, the real DAL store and the real encrypted database, with the faults the DAL exists to survive:
// pages and saves refused (before the DB sees them, or after it committed but the reply was lost), the DB
// process closing under a write, and a crash that rebuilds everything from the file. After every step each
// conversation's persisted cursor may only claim seqs that are on disk or that the server never had; after a
// quiet sync everything the server holds is on disk.

const tick = () => new Promise<void>((r) => setImmediate(r));

function flaky(client: PortClient, random: () => number, rates: { before: number; after: number }): PortClient {
  const refused = <C extends AnyChannel>(correlationId: string) =>
    ({ ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true }, correlationId }) as ResultOf<C>;
  return {
    attach: (port) => client.attach(port),
    detach: () => client.detach(),
    close: () => client.close(),
    async call(channel, payload, correlationId) {
      const writes = channel.name === 'dal:appendPage' || channel.name === 'dal:saveState';
      if (writes && random() < rates.before) return refused(correlationId);
      const result = await client.call(channel, payload, correlationId);
      if (writes && random() < rates.after) return refused(correlationId);
      return result;
    },
  };
}

async function simulate(seed: number, steps: number) {
  const random = rng(seed);
  const server = createServer(random, { holeRate: 0.05, sendRetryRate: 0.1, syncErrorRate: 0.03 });
  const dir = mkdtempSync(join(tmpdir(), 'deskflow-dalstress-'));
  const key = randomBytes(32);
  const log = createLogger([]);
  let link = null as DalLink | null;
  let store!: ReturnType<typeof createPersistenceCoordinator>;
  let engine!: Engine;
  let timers: { fn: () => void; cancelled: boolean }[] = [];
  let up = false;
  let generation = 0;

  async function boot(faults: boolean) {
    link = openDalLink(dir, key);
    const client = faults ? flaky(link.client, random, { before: 0.08, after: 0.04 }) : link.client;
    const persistence = await openChatPersistence(client, log);
    const restored = await persistence.load();
    store = createPersistenceCoordinator({ persistence, initial: restored,
      capture: () => ({ convs: engine.convs, outbox: engine.outbox, ids: restored.ids }),
      recover: (id, cursor) => engine.recoverCursor(id, cursor),
    });
    const mine = ++generation;
    engine = createEngine(
      {
        user: 'bob',
        send: (type, payload) => {
          if (up && mine === generation) server.receive(type, payload as Record<string, unknown>);
        },
        persistMessage: (m) => store.appendMessage(m),
        persistState: () => store.saveState(),
        changed: () => undefined,
        phase: () => undefined,
        schedule: (fn) => {
          const t = { fn, cancelled: false };
          timers.push(t);
          return () => (t.cancelled = true);
        },
        random,
      },
      { convs: restored.convs, outbox: restored.outbox },
    );
  }

  async function crash(faults = true) {
    up = false;
    generation++;
    server.disconnect();
    timers = [];
    link!.shutdown();
    await boot(faults);
  }

  function connect() {
    if (up) return;
    server.connect();
    up = true;
    engine.onConnected();
  }

  function disconnect() {
    if (!up) return;
    up = false;
    server.disconnect();
    engine.onDisconnected();
  }

  function fireTimers() {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
  }

  function persisted(): { cursors: Map<number, number>; seqs: Map<number, Set<number>> } {
    const raw = new DatabaseSync(join(dir, 'chat.db'), { readOnly: true });
    try {
      const cursors = new Map((raw.prepare('SELECT conv_id, cursor FROM conv_state').all() as { conv_id: number; cursor: number }[]).map((r) => [r.conv_id, r.cursor]));
      const seqs = new Map<number, Set<number>>();
      for (const r of raw.prepare('SELECT conv_id, server_id FROM messages').all() as { conv_id: number; server_id: number }[]) {
        const set = seqs.get(r.conv_id) ?? new Set<number>();
        set.add(r.server_id);
        seqs.set(r.conv_id, set);
      }
      return { cursors, seqs };
    } finally {
      raw.close();
    }
  }

  function checkCursors(where: string) {
    const { cursors, seqs } = persisted();
    for (const [conv, cursor] of cursors) {
      const have = seqs.get(conv) ?? new Set<number>();
      const held = new Set((server.logs.get(conv) ?? []).map((m) => m.server_id));
      for (let seq = 1; seq <= cursor; seq++) {
        if (have.has(seq)) continue;
        if (held.has(seq)) throw new Error(`seed ${seed} ${where}: conv ${conv} cursor ${cursor} claims seq ${seq}, which the server has and the disk lacks`);
      }
    }
  }

  await boot(true);
  let next = 0;
  try {
    for (let step = 0; step < steps; step++) {
      const r = random();
      const conv = 1 + Math.floor(random() * 4);
      if (r < 0.2) {
        const id = `c${seed}-${next++}`;
        void engine.queueSend({ clientMsgId: id, convId: conv, body: `mine ${id}`, ts: next });
      } else if (r < 0.45) server.post(conv, `theirs ${step}`);
      else if (r < 0.75) server.deliver(engine, 1 + Math.floor(random() * 20));
      else if (r < 0.8) fireTimers();
      else if (r < 0.84) engine.markRead(conv);
      else if (r < 0.88) disconnect();
      else if (r < 0.93) connect();
      else if (r < 0.96) {
        await tick();
        checkCursors(`step ${step} after settle`);
      } else if (r < 0.98) {
        link!.shutdown();
        await tick();
        await crash();
      } else await crash();
      checkCursors(`step ${step}`);
      if (random() < 0.3) await Promise.resolve();
    }

    server.chaos.sendRetryRate = 0;
    server.chaos.syncErrorRate = 0;
    server.chaos.holeRate = 0;
    await store.flush();
    await crash(false);
    connect();
    let rounds = 0;
    do {
      server.deliver(engine, 1_000);
      fireTimers();
      await store.flush();
      await tick();
      rounds++;
    } while ((server.pendingFrames() > 0 || timers.some((t) => !t.cancelled)) && rounds < 2_000);
    await store.flush();
    expect(rounds).toBeLessThan(2_000);

    const { cursors, seqs } = persisted();
    for (const [conv, log] of server.logs) {
      const have = seqs.get(conv) ?? new Set<number>();
      for (const m of log) expect(have.has(m.server_id), `seed ${seed} conv ${conv} seq ${m.server_id} missing on disk`).toBe(true);
      expect(cursors.get(conv), `seed ${seed} conv ${conv} cursor`).toBe(server.last.get(conv));
    }
  } finally {
    link?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('stress: chat engine over the real DAL and database', () => {
  const SEEDS = Array.from({ length: Number(process.env.STRESS_DAL_SEEDS ?? 20) }, (_, i) => i + 1);

  it.each(SEEDS)('seed %i: a cursor never claims a missing row, and a quiet sync leaves everything on disk', async (seed) => {
    await simulate(seed, 600);
  });
});

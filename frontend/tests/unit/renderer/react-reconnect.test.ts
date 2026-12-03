import { describe, expect, it } from 'vitest';
import { createReactPuller } from '../../../src/chat/application/react-pull';
import { createPendingReacts } from '../../../src/renderer/features/chat/application/pending-reacts';
import { createReactLane } from '../../../src/renderer/features/chat/application/react-lane';
import { REACT_PULL_TIMEOUT_MS } from '../../../src/shared/limits';
import type { AppliedReact, PullReq, PullRes, PulledMsg, ReactAck, ReactOpWire } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The sender lane and the receiver together over a fake server: the order on a reconnect is priority pull, then resend, then flush,
// and a batch the server applied whose ACK was lost is answered again from its ids, never applied twice.

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function rig(opts: { holdPull?: boolean } = {}) {
  const clock = createFakeScheduler();
  const log: string[] = [];
  // The device's store: the rev of each message it holds, and the server's: rev, counts, and the ops it already applied.
  const device = new Map<number, number>([[100, 1]]);
  const server = { rev: 1, counts: {} as Record<string, number>, applied: new Set<string>(), applyCount: 0 };
  const pulls: PullReq[] = [];
  let release: (() => void) | null = null;
  const stateOf = (msg: number): PulledMsg => ({ msg, rev: server.rev, counts: { ...server.counts }, mine: Object.keys(server.counts) });

  const puller = createReactPuller({
    api: {
      async pull(req): Promise<PullRes> {
        pulls.push(req);
        log.push(`pull:${req.queue}`);
        if (opts.holdPull) await new Promise<void>((resolve) => { release = resolve; });
        return { status: 'OK', synced_at: '2026-12-02T08:00:00Z', chats: req.chats.map((c) => ({ conv: c.conv, msgs: c.msgs.map((m) => stateOf(m.msg)) })) };
      },
    },
    store: {
      async knownRevs(_conv, ids) { return ids.filter((id) => device.has(id)).map((id) => ({ msg: id, rev: device.get(id)! })); },
      async staleReacts() { return []; },
      async markReactStale() { /* nothing is stale in this scenario */ },
      async applyReactState(_conv, msgs): Promise<AppliedReact[]> {
        const out: AppliedReact[] = [];
        for (const m of msgs) {
          if (m.rev <= (device.get(m.msg) ?? Infinity)) continue;
          device.set(m.msg, m.rev);
          out.push({ conv: 1, serverId: m.msg, rev: m.rev, added: Object.keys(m.counts) });
        }
        return out;
      },
    },
    setTimer: clock.schedule, now: clock.now, me: () => 'bob', applied: () => undefined,
  });

  /** The server's REACT: a batch whose ids it knows changes nothing and gets the current state. */
  const serve = (conv: number, ops: ReactOpWire[]): ReactAck => {
    for (const op of ops) {
      if (server.applied.has(op.client_react_id)) continue;
      server.applied.add(op.client_react_id);
      server.applyCount += 1;
      server.rev += 1;
      if (op.op === 'add') server.counts[op.emoji!] = (server.counts[op.emoji!] ?? 0) + 1;
    }
    return { status: 'OK', conv, ids: ops.map((o) => o.client_react_id), msgs: [{ msg: 100, rev: server.rev, counts: { ...server.counts }, mine: Object.keys(server.counts) }], rejected: [] };
  };

  let up = true;
  const lost: ReactAck[] = [];
  const lane = createReactLane({
    pending: createPendingReacts({ getItem: () => null, setItem: () => undefined, removeItem: () => undefined }, 'k'),
    now: () => 1_800_000_000_000 + clock.now(), random: () => 0.5, setTimer: clock.schedule,
    transmit: (conv, ops) => {
      if (!up) return false;
      log.push('transmit');
      const ack = serve(conv, ops);
      // The first batch is applied by the server but its ACK never arrives; later ones are answered.
      if (lost.length === 0 && server.applyCount === ops.length) lost.push(ack);
      else void lane.onAck(ack);
      return true;
    },
    mine: () => new Set<string>(),
    applyAck: async (_conv, msgs) => msgs.map((m) => {
      const newer = m.rev > (device.get(m.msg) ?? 0);
      if (newer) device.set(m.msg, m.rev);
      return { msg: m.msg, applied: newer };
    }),
    pull: () => { log.push('pull-start'); return puller.pullPriority(); },
    overlayChanged: () => undefined,
    newId: () => 'r1',
  });
  return { clock, log, lane, puller, device, server, pulls, setUp: (v: boolean) => { up = v; }, release: () => release?.() };
}

describe('reconnect: the pull comes before the resend', () => {
  it('ACK lost and socket dropped: the pull brings the new rev, the resend is deduped by its ids, and the overlay clears', async () => {
    const t = rig();
    t.puller.view({ active: 1, open: [1], visible: { 1: [100] } });
    await flush();
    t.log.length = 0;
    t.lane.tap({ conv: 1, serverId: 100, op: 'add', emoji: '❤️' });
    t.clock.advance(500);
    expect(t.log).toEqual(['transmit']);
    expect(t.server.rev).toBe(2); // applied, its ACK lost
    expect(t.lane.overlay(1, 100)).toHaveLength(1);

    t.setUp(false);
    t.lane.onDisconnect();
    t.setUp(true);
    t.log.length = 0;
    await t.lane.onReconnect();
    await flush();

    // Priority pull first (the visible message at the rev this device holds), then the same batch again.
    expect(t.log).toEqual(['pull-start', 'pull:priority', 'transmit']);
    expect(t.pulls.at(-1)).toEqual({ queue: 'priority', chats: [{ conv: 1, active: true, msgs: [{ msg: 100, rev: 1 }] }] });
    expect(t.server.applyCount).toBe(1); // the resend changed nothing
    expect(t.server.rev).toBe(2);
    expect(t.device.get(100)).toBe(2);
    expect(t.lane.overlay(1, 100)).toEqual([]);
  });

  it('a slow pull does not block sending for more than REACT_PULL_TIMEOUT_MS', async () => {
    const t = rig({ holdPull: true });
    t.puller.view({ active: 1, open: [1], visible: { 1: [100] } });
    await flush();
    t.lane.tap({ conv: 1, serverId: 100, op: 'add', emoji: '❤️' });
    t.clock.advance(500);
    t.lane.onDisconnect();
    t.log.length = 0;
    const reconnect = t.lane.onReconnect();
    await flush();
    t.clock.advance(REACT_PULL_TIMEOUT_MS - 1);
    await flush();
    expect(t.log).not.toContain('transmit');
    t.clock.advance(1);
    await reconnect;
    expect(t.log).toContain('transmit');
  });
});

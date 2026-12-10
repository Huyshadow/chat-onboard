import { describe, expect, it } from 'vitest';
import { createReactPuller } from '../../../src/chat/application/reactions/react-pull';
import { createPendingReacts } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import { createReactLane } from '../../../src/renderer/features/chat/application/reactions/react-lane';
import { foldLogRows, type MsgReactRows } from '../../../src/shared/domain/react-state';
import { REACT_PULL_TIMEOUT_MS } from '../../../src/shared/limits';
import type { AppliedReact, LogPage, LogRow, ReactAck, ReactOpWire } from '../../../src/shared/domain/chat-domain';
import { createFakeScheduler } from '../../helpers/fake-scheduler';

// The sender lane and the receiver together over a fake server: the order on a reconnect is priority pull, then resend, then flush,
// and a batch the server applied whose ACK was lost is answered again from its ids with the same seqs, never applied twice.

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function rig(opts: { holdPull?: boolean } = {}) {
  const clock = createFakeScheduler();
  const log: string[] = [];
  // The device's store: each message's rows and rev (the seq of its last applied row) and the chat's cursor. The server's: its log, and the ops it already applied.
  const device = { rev: new Map<number, number>([[100, 1]]), rows: new Map<number, MsgReactRows>(), cursor: 1 };
  const server = { rows: [{ seq: 1, msg: 100, user: 'alice', key: '👍', op: 'add', amount: 1, at: '2026-12-03T10:00:00Z' }] as LogRow[], applied: new Map<string, number>(), applyCount: 0 };
  const asked: { conv: number; since: number }[] = [];
  let release: (() => void) | null = null;

  const puller = createReactPuller({
    api: {
      async log(conv, since): Promise<LogPage> {
        asked.push({ conv, since });
        log.push('pull:log');
        if (opts.holdPull) await new Promise<void>((resolve) => { release = resolve; });
        const rows = server.rows.filter((r) => r.seq > since);
        return { status: 'OK', rows, lastSeq: server.rows.at(-1)?.seq ?? 0, logStartSeq: 1, more: false };
      },
    },
    store: {
      async reactLastSeq() { return device.cursor; },
      async markReactResync() { /* the log is never pruned in this scenario */ },
      async reactStates() { return []; },
      async knownRevs(_conv, ids) { return ids.filter((id) => device.rev.has(id)).map((id) => ({ msg: id, rev: device.rev.get(id)! })); },
      async markReactStale() { /* nothing is stale in this scenario */ },
      async applyReactLog(conv, rows, lastSeq): Promise<AppliedReact[]> {
        const out: AppliedReact[] = [];
        for (const msg of new Set(rows.map((r) => r.msg))) {
          const fold = foldLogRows(device.rows.get(msg) ?? [], device.rev.get(msg) ?? 0, rows.filter((r) => r.msg === msg), 'bob', false);
          if (fold.rev <= (device.rev.get(msg) ?? 0)) continue;
          device.rows.set(msg, fold.rows);
          device.rev.set(msg, fold.rev);
          out.push({ conv, serverId: msg, rev: fold.rev, added: [] });
        }
        device.cursor = Math.max(device.cursor, lastSeq);
        return out;
      },
    },
    setTimer: clock.schedule, now: clock.now, me: () => 'bob', applied: () => undefined,
  });

  /** The server's REACT: an op whose id it knows changes nothing and gets the seq it had; a new one is a row of the log. */
  const serve = (conv: number, ops: ReactOpWire[]): ReactAck => {
    for (const op of ops) {
      if (server.applied.has(op.client_react_id)) continue;
      const seq = (server.rows.at(-1)?.seq ?? 0) + 1;
      server.applied.set(op.client_react_id, seq);
      server.applyCount += 1;
      server.rows.push({ seq, msg: op.msg, user: 'bob', key: op.emoji!, op: 'add', amount: 1, at: '2026-12-03T10:00:01Z' });
    }
    return { status: 'OK', conv, ids: ops.map((o) => o.client_react_id), seqs: ops.map((o) => ({ clientReactId: o.client_react_id, seq: server.applied.get(o.client_react_id)! })) };
  };

  let up = true;
  const lost: ReactAck[] = [];
  const lane = createReactLane({
    device: 'd1',
    pending: createPendingReacts({ getItem: () => null, setItem: () => undefined, removeItem: () => undefined }, 'k'),
    now: () => 1_800_000_000_000 + clock.now(), random: () => 0.5, setTimer: clock.schedule,
    transmit: (conv, ops) => {
      if (!up) return false;
      log.push('transmit');
      const ack = serve(conv, ops);
      // The first batch is applied by the server but its ACK never arrives; later ones are answered.
      if (lost.length === 0 && server.applyCount === ops.length) lost.push(ack);
      else lane.onAck(ack);
      return true;
    },
    mine: () => new Set<string>(),
    pull: () => { log.push('pull-start'); return puller.pullPriority(); },
    overlayChanged: () => undefined,
    newId: () => 'r1',
  });
  /** The Page reads message 100 from the store: the lane clears what the store has caught up with. */
  const pageRead = () => lane.observed(1, 100, device.rev.get(100) ?? 0);
  return { clock, log, lane, puller, device, server, asked, pageRead, setUp: (v: boolean) => { up = v; }, release: () => release?.() };
}

describe('reconnect: the pull comes before the resend', () => {
  it('ACK lost and socket dropped: the log pull brings my row, the resend is deduped by its ids (same seq), and the overlay clears at the page read', async () => {
    const t = rig();
    t.puller.view({ active: 1, open: [1], visible: { 1: [100] } });
    await flush();
    t.log.length = 0;
    t.asked.length = 0;
    t.lane.tap({ conv: 1, serverId: 100, op: 'add', emoji: '❤️' });
    t.clock.advance(500);
    expect(t.log).toEqual(['transmit']);
    expect(t.server.rows.at(-1)).toMatchObject({ seq: 2, user: 'bob', key: '❤️' }); // applied, its ACK lost
    expect(t.lane.overlay(1, 100)).toHaveLength(1);

    t.setUp(false);
    t.lane.onDisconnect();
    t.setUp(true);
    t.log.length = 0;
    await t.lane.onReconnect();
    await flush();

    // Priority pull first (the chat's log from this device's cursor), then the same batch again.
    expect(t.log).toEqual(['pull-start', 'pull:log', 'transmit']);
    expect(t.asked).toEqual([{ conv: 1, since: 1 }]);
    expect(t.server.applyCount).toBe(1); // the resend changed nothing
    expect(t.device.rev.get(100)).toBe(2);
    expect(t.device.cursor).toBe(2);
    // The resend's ACK names the seq the first one got; the page has read the message at that seq, so the overlay goes at the read.
    expect(t.lane.overlay(1, 100)).toHaveLength(1);
    t.pageRead();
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

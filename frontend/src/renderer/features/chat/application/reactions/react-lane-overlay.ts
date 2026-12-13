import type { PendingOp } from './pending-reacts';
import type { createLatency } from './react-lane-latency';
import type { LaneCtx } from './react-lane-state';
import type { OverlayEntry, ReactLane } from './react-lane-types';

/** What the page draws before the store has caught up: the +1 / clear overlay, its read-back and the "sending" mark. */
export function createOverlay(S: LaneCtx, latency: ReturnType<typeof createLatency>): Pick<ReactLane, 'overlay' | 'pulledOp' | 'observed' | 'sendingMark'> {
  const { latencyRow, notePainting } = latency;
  const { d, chats, ops, chatOf, live, finish } = S;
  return {
    overlay(conv, serverId, clientMsgId, baseRev = 0) {
      const c = chats.get(conv);
      if (!c) return [];
      const hit = (p: PendingOp) => (serverId !== null && p.serverId === serverId) || (clientMsgId !== undefined && p.clientMsgId === clientMsgId);
      const optimistic = live(c).filter((o) => hit(o.p) && (!o.restored || o.p.attempted === false)
        && (o.pulledSeq === undefined || o.pulledSeq > baseRev));
      const list = [...c.acked.map((a) => a.op), ...optimistic.map((o) => o.p)]
        .filter(hit)
        .sort((a, b) => a.seq - b.seq);
      // The page is drawing these ops' +1 now: the next paint is their `t_paint_optimistic`.
      if (d.afterPaint) for (const o of optimistic) notePainting(o);
      const out: OverlayEntry[] = [];
      for (const p of list) {
        const last = out.at(-1);
        if (p.op === 'add' && last?.op === 'add' && last.reactKey === p.emoji) last.delta += 1;
        else out.push({ reactKey: p.emoji ?? null, op: p.op, delta: p.op === 'add' ? 1 : 0 });
      }
      return out;
    },

    pulledOp(conv, serverId, id, seq) {
      const o = ops.get(id);
      if (o?.p.attempted && o.p.conv === conv && o.p.serverId === serverId) o.pulledSeq = seq;
    },

    observed(conv, serverId, rev) {
      const c = chats.get(conv);
      if (!c) return;
      const gone = c.acked.filter((a) => a.op.serverId === serverId && a.seq <= rev);
      if (gone.length === 0) return;
      c.acked = c.acked.filter((a) => !gone.includes(a));
      for (const a of gone) {
        const o = ops.get(a.op.clientReactId);
        if (o && o.state === 'A8') {
          latencyRow(o, true);
          finish(o);
        }
      }
      d.overlayChanged(conv);
    },

    sendingMark(conv, serverId, clientMsgId) {
      return live(chatOf(conv)).some(
        (o) => o.restored && ((serverId !== null && o.p.serverId === serverId) || (clientMsgId !== undefined && o.p.clientMsgId === clientMsgId)),
      );
    },
  };
}

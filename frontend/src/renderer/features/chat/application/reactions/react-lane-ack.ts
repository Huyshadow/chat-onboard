import type { createLatency } from './react-lane-latency';
import type { createSender } from './react-lane-send';
import type { LaneCtx } from './react-lane-state';
import type { Acked, ReactLane } from './react-lane-types';

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id));

/** REACT_ACK_BATCH (A6/A7 -> A8): what the server answered for the in-flight batch, op by op. */
export function createAckHandler(S: LaneCtx, latency: ReturnType<typeof createLatency>, sender: ReturnType<typeof createSender>): Pick<ReactLane, 'onAck'> {
  const { retry, release, holdAcked } = sender;
  const { latencyRow } = latency;
  const { d, observe, mono, chats, ops, enter, live, finish } = S;
  return {
    onAck(ack) {
      const ackedAt = mono();
      const seqOf = ack.status === 'OK' ? new Map(ack.seqs.map((x) => [x.clientReactId, x.seq])) : new Map<string, number>();
      observe.emit('react.acked', {
        conv_id: ack.conv, op_ids: ack.ids, status: ack.status,
        // `seqs`: each op's log seq. `revs` keeps the (msg, seq) pairs under the name the OKR ledger joins on.
        ...(ack.status === 'OK' && {
          seqs: ack.seqs.map((x) => [x.clientReactId, x.seq]),
          revs: ack.seqs.flatMap((x) => { const o = ops.get(x.clientReactId); return o && o.p.serverId !== null ? [[o.p.serverId, x.seq]] : []; }),
          server_ts: ack.server_ts, ack_enqueued_ms: ack.ack_enqueued_ms,
        }),
        ...(ack.status === 'RATE_LIMITED' && { retry_after_ms: ack.retry_after_ms }),
      });
      const c = chats.get(ack.conv);
      const f = c?.inFlight;
      if (!c || !f || !sameIds(ack.ids, f.ids)) return; // late or duplicate
      for (const o of f.ops) o.t.ack = ackedAt;
      if (ack.status === 'RATE_LIMITED') {
        observe.emit('react.refused', { conv_id: ack.conv, op_ids: ack.ids, reason: 'RATE_LIMITED', retry_after_ms: ack.retry_after_ms, q: live(c).length });
        retry(c, ack.retry_after_ms);
        return;
      }
      if (ack.status === 'RETRY') {
        retry(c);
        return;
      }
      f.ackTimer?.();
      f.ackTimer = undefined;
      f.retryTimer?.();
      f.retryTimer = undefined;
      const rejected = new Set((ack.rejected ?? []).map((r) => r.client_react_id));
      const hold: Acked[] = [];
      for (const o of f.ops) {
        if (rejected.has(o.p.clientReactId) || o.p.serverId === null) {
          latencyRow(o, false);
          finish(o);
          continue;
        }
        const seq = seqOf.get(o.p.clientReactId);
        if (seq === undefined) {
          // The server named no seq for it (and did not reject it): nothing to wait for.
          latencyRow(o, false);
          finish(o);
          continue;
        }
        // Saved with its seq: a restart before the store reads it draws it again instead of losing it.
        o.p = { ...o.p, ackSeq: seq };
        d.pending.put(o.p);
        enter(o, 'A8');
        hold.push({ op: o.p, seq });
      }
      holdAcked(c, hold);
      d.overlayChanged(c.conv);
      release(c);
    },
  };
}

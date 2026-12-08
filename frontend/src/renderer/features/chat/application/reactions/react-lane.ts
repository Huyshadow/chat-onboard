// The reaction sender lane (A0-A10). It lives in the Page, which owns pending_reacts, and hands one REACT batch per chat to the
// chat process through `transmit`. The server answers with the log seq of every op in the batch (REACT_ACK_BATCH, protocol v11) and
// no counts: my own taps reach the store like everybody's, as rows of the chat's react log, so the overlay holds each ACKed op until
// the message has applied that seq.
//
//   A0  idle
//   A1  tapped: +1 overlay, saved to pending_reacts
//   A2  waits: the message has no server_id yet (my own unsent message), goes after its ACK
//   A3  merge before flush (react-merge-ops)
//   A4  dropped by the merge: removed from pending, overlay cleared
//   A5  queued for the next flush (every 500 ms, one batch per chat)
//   A6  sending: in the chat's one in-flight batch, ACK timer 5 s
//   A7  retry wait: no ACK in 5 s, RATE_LIMITED or RETRY; the SAME batch goes out again after 1, 2, 4 ... <= 30 s +-20 %
//       (or retry_after_ms), never re-merged
//   A8  ACKed (a seq per op): kept in pending with its `ackSeq` and never resent; the overlay stays until the page has read the message
//       at seq >= the op's ACK seq (the store's log pull applied the row), also across a restart. There is no timer: a pull that fails
//       leaves my tap drawn, never rolled back. The ACK writes nothing and never moves the message's rev
//   A9  overlay cleared (the next state is A0)
//   A10 socket dropped: in-flight batch and pending are kept, timers stopped; on reconnect: pull, resend, flush
//
// Give up: an op older than 1 day is dropped from pending and its overlay is cleared. Rejected ops (ACK `rejected`) are final: the
// overlay is cleared and they are never resent. An op the ACK gives no seq (neither rejected nor numbered) has nothing to wait for:
// its overlay is cleared at once.

import { REACT_ACK_TIMEOUT_MS, REACT_BACKOFF_MAX_MS, REACT_FLUSH_MS } from '@shared/limits';
import type { PendingOp } from './pending-reacts';
import { createAckHandler } from './react-lane-ack';
import { createLatency } from './react-lane-latency';
import { createOverlay } from './react-lane-overlay';
import { createSender } from './react-lane-send';
import { createLaneState } from './react-lane-state';
import type { Op, ReactLane, ReactLaneDeps } from './react-lane-types';

export { REACT_ACK_TIMEOUT_MS, REACT_BACKOFF_MAX_MS, REACT_FLUSH_MS };
export type { LaneState, OverlayEntry, ReactLane, ReactLaneDeps, TapInput } from './react-lane-types';

export function createReactLane(d: ReactLaneDeps): ReactLane {
  const S = createLaneState(d);
  const latency = createLatency(S);
  const sender = createSender(S);
  const ack = createAckHandler(S, latency, sender);
  const overlay = createOverlay(S, latency);
  const { scheduleFlush, flushAll, resendAll, settle } = sender;
  const { leaveOffline, replayBatch } = latency;
  const { observe, mono, chats, ops, run, chatOf, enter, newId, unsent, queuedOps, stopTimers, hydrate } = S;
  return {
    tap(input) {
      const p: PendingOp = {
        clientReactId: newId(),
        conv: input.conv,
        serverId: input.serverId,
        ...(input.clientMsgId !== undefined && { clientMsgId: input.clientMsgId }),
        op: input.op,
        ...(input.emoji !== undefined && { emoji: input.emoji }),
        ...(input.effect && { effect: input.effect }),
        at: d.now(),
        attempted: false,
        seq: ++run.lastSeq,
      };
      const o: Op = { p, state: 'A0', restored: false, t: { tap: mono() } };
      ops.set(p.clientReactId, o);
      d.pending.put(p);
      enter(o, 'A1');
      if (p.serverId === null) enter(o, 'A2');
      d.overlayChanged(p.conv);
      const c = chatOf(p.conv);
      observe.emit('react.tap', {
        conv_id: p.conv, op_id: p.clientReactId, msg_id: p.serverId, emoji_id: p.emoji ?? null, action: p.op,
        source: input.source ?? 'ui', was_online: run.connected, queue_depth: unsent(c).length,
      });
      // A tap that lands while the flush timer runs joins the batch the first one started: that is the coalescing.
      if (c.flushTimer && c.head !== undefined) observe.emit('react.coalesced', { conv_id: p.conv, op_id: p.clientReactId, merged_into_op: c.head, flush_ms: REACT_FLUSH_MS });
      else c.head = p.clientReactId;
      scheduleFlush(c);
      return p.clientReactId;
    },

    messageAcked(clientMsgId, serverId) {
      d.pending.mapMessage(clientMsgId, serverId);
      const touched = new Set<number>();
      for (const o of ops.values()) {
        if (o.p.clientMsgId !== clientMsgId || o.p.serverId !== null) continue;
        o.p = { ...o.p, serverId };
        enter(o, 'A5');
        touched.add(o.p.conv);
      }
      for (const conv of touched) scheduleFlush(chatOf(conv));
    },

    onDisconnect(reason = 'closed') {
      run.connected = false;
      run.epoch += 1;
      for (const c of chats.values()) {
        stopTimers(c);
        for (const o of c.inFlight?.ops ?? []) enter(o, 'A10');
      }
      observe.emit('ws.disconnect', { reason });
      if (run.offlineSince === null) {
        run.offlineSince = d.now();
        observe.emit('offline.enter', { queued_ops: queuedOps() });
      }
    },

    async onReconnect() {
      const mine = ++run.epoch;
      run.connected = false;
      const before = new Map([...chats].filter(([, c]) => c.inFlight).map(([conv, c]) => [conv, c.inFlight!]));
      observe.emit('ws.connect', { reason: 'reconnect' });
      leaveOffline();
      await settle(d.pull());
      if (mine !== run.epoch) return; // the socket dropped again, or a newer start took over
      run.connected = true;
      replayBatch(() => {
        resendAll(before);
        flushAll();
      });
    },

    hydrate,

    async onAppStart() {
      const mine = ++run.epoch;
      run.connected = false;
      hydrate();
      observe.emit('ws.connect', { reason: 'app_start' });
      leaveOffline();
      await settle(d.pull());
      if (mine !== run.epoch) return;
      run.connected = true;
      replayBatch(() => {
        resendAll(new Map());
        flushAll();
      });
    },

    state(clientReactId) {
      return ops.get(clientReactId)?.state ?? 'A0';
    },

    counts() {
      let pending = 0;
      let inflight = 0;
      for (const o of ops.values()) {
        if (o.state === 'A8') continue;
        if (chats.get(o.p.conv)?.inFlight?.ops.includes(o)) inflight += 1;
        else pending += 1;
      }
      return { pending, inflight };
    },

    dispose() {
      for (const c of chats.values()) stopTimers(c);
    },
    ...ack,
    ...overlay,
  };
}

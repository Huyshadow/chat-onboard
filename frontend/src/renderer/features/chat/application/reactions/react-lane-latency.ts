import type { LaneCtx } from './react-lane-state';
import type { Op } from './react-lane-types';
import { round1 } from '@shared/round';

/** The harness's observability: each op's `react.latency` row with its paint stamps, and the offline and replay rows. */
export function createLatency(S: LaneCtx) {
  const { d, observe, mono, run, queuedOps } = S;

  /** The op's `react.latency` row, once, when it is acked. `paintAck`: wait for the next paint to stamp what the page drew of the read-back. */
  const latencyRow = (o: Op, paintAck: boolean) => {
    if (o.rowed || o.t.ack === undefined) return;
    o.rowed = true;
    const out = (paintedAck?: number) => observe.emit('react.latency', {
      conv_id: o.p.conv, op_id: o.p.clientReactId, ...(o.p.serverId !== null && { msg_id: o.p.serverId }),
      ...(o.t.tap !== undefined && { t_tap: round1(o.t.tap) }),
      ...(o.t.enqueue !== undefined && { t_enqueue: round1(o.t.enqueue) }),
      ...(o.t.sent !== undefined && { t_sent: round1(o.t.sent) }),
      t_ack: round1(o.t.ack!),
      ...(o.t.paintOpt !== undefined && { t_paint_optimistic: round1(o.t.paintOpt) }),
      ...(paintedAck !== undefined && { t_paint_ack: round1(paintedAck) }),
    });
    if (paintAck && d.afterPaint) d.afterPaint(() => out(mono()));
    else out();
  };

  /** The page drew this op's +1: the next paint is `t_paint_optimistic` (one callback for every op drawn in the same frame). */
  const notePainting = (o: Op) => {
    if (!d.afterPaint || o.painting || o.t.paintOpt !== undefined) return;
    o.painting = true;
    run.paintQueue.push(o);
    if (run.paintQueue.length > 1) return;
    d.afterPaint(() => {
      const at = mono();
      for (const q of run.paintQueue) {
        q.painting = false;
        q.t.paintOpt = at;
      }
      run.paintQueue = [];
    });
  };

  /** The socket is up again (or for the first time): the outage, if there was one, is over. */
  const leaveOffline = () => {
    if (run.offlineSince === null) return;
    observe.emit('offline.exit', { duration: d.now() - run.offlineSince, queued_ops: queuedOps() });
    run.offlineSince = null;
  };

  /** The reconnect's resend and flush, counted: how many ops went out and whether the socket took them. */
  const replayBatch = (go: () => void) => {
    run.tally = { n: 0, ok: 0 };
    try {
      go();
    } finally {
      const t = run.tally;
      run.tally = null;
      if (t && t.n > 0) observe.emit('replay', { n_ops: t.n, outcome: t.ok === t.n ? 'sent' : t.ok === 0 ? 'refused' : 'partial' });
    }
  };

  return { latencyRow, notePainting, leaveOffline, replayBatch };
}

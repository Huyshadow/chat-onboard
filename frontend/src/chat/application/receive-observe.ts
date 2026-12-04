// Harness only: `ui.recv {msg_id, receive_ms}` for each message another member sent that this device just received, and a
// `perf.sample {receive_p95}` once a second while messages arrive (the collector merges it into the device's last sample).
// receive_ms is this device's clock minus the message's server timestamp: both clocks are the same machine in a harness run.
// A catch-up page (getDifference after a restart) carries old messages: those rows say `catch_up: true` and stay out of the p95.
import type { ReactObserver } from '@shared/observe/event';

/** Older than this is a catch-up, not a live receive. */
export const LIVE_RECEIVE_MAX_MS = 60_000;

export interface ReceiveProbeDeps {
  observe: ReactObserver;
  me(): string | undefined;
  /** Wall clock, ms. */
  now(): number;
  /** The session's timer (`schedule`); returns a cancel. */
  setTimer(fn: () => void, ms: number): () => void;
}

/** The one field of an update this reads, in the inbound queue's shape. */
export interface ReceivedUpdate {
  convId: number;
  serverId?: number;
  message?: { sender: string; ts: number; serverId: number };
}

export function createReceiveProbe(d: ReceiveProbeDeps): { received(updates: readonly ReceivedUpdate[]): void } {
  let window: number[] = [];
  let armed = false;
  const flush = () => {
    armed = false;
    if (window.length === 0) return;
    const sorted = [...window].sort((a, b) => a - b);
    window = [];
    d.observe.emit('perf.sample', { receive_p95: sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] });
  };
  return {
    received(updates) {
      const me = d.me();
      for (const u of updates) {
        const m = u.message;
        if (!m || m.sender === me) continue;
        const ms = Math.max(0, d.now() - m.ts);
        const live = ms <= LIVE_RECEIVE_MAX_MS;
        d.observe.emit('ui.recv', { conv_id: u.convId, msg_id: m.serverId, receive_ms: ms, ...(!live && { catch_up: true }) });
        if (live) window.push(ms);
      }
      if (window.length > 0 && !armed) {
        armed = true;
        d.setTimer(flush, 1000);
      }
    },
  };
}

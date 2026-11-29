import { MAX_PENDING_PER_CHAT } from '../../application/message-submission';

/** What my last message shows once sent (v1/3): how far the others got. */
export type ReceiptLabel = 'Sent' | 'Delivered' | 'Seen';

// What the send path shows (spec §6.3, v1/6): each indicator is a pure function of state the engine already published,
// so the UI never invents one. The words are the diagram's.

export type BubbleStatus = 'sending' | 'sent' | 'delivered' | 'seen' | 'failed';

/** 🕒 while the row is pending or uploading; the v1/3 receipt label once sent; failed (tap to retry). */
export function bubbleStatus(row: { status: 'uploading' | 'pending' | 'failed' | 'sent' }, label: ReceiptLabel | null): BubbleStatus {
  if (row.status === 'failed') return 'failed';
  if (row.status !== 'sent') return 'sending';
  return label === 'Seen' ? 'seen' : label === 'Delivered' ? 'delivered' : 'sent';
}

const RANK: Record<BubbleStatus, number> = { sending: 0, failed: 0, sent: 1, delivered: 2, seen: 3 };

/**
 * A row that reached the server never goes back on screen: a stale pending or failed event after it is ignored.
 * Only a send that has not been accepted moves between sending and failed (a retry goes failed → sending).
 */
export function advanceStatus(prev: BubbleStatus | undefined, next: BubbleStatus): BubbleStatus {
  return prev !== undefined && RANK[prev] > RANK[next] ? prev : next;
}

/** The connection as the pages see it (`ChatStatus.state` on the desktop, the snapshot's `state` on the web). */
export type ConnState = 'off' | 'offline' | 'connecting' | 'syncing' | 'online';
/** The engine's phase: storage_full (G10) and sync_failed stop catch-up for good. */
export type EnginePhase = 'syncing' | 'online' | 'storage_full' | 'sync_failed';
export type SendState = 'idle' | 'sending' | 'waiting_network' | 'rate_limited' | 'retrying';

/** My rows still on their way: what "Waiting for network" counts (R2). Read off the rows, so both clients agree. */
export function pendingCount(messages: readonly { mine: boolean; state: 'uploading' | 'pending' | 'failed' | 'sent' }[]): number {
  return messages.filter((m) => m.mine && (m.state === 'pending' || m.state === 'uploading')).length;
}

/**
 * The one state string both clients publish (`ChatStatus.state` on the desktop, the snapshot's `state` on the web), read as
 * the connection and the engine's phase. A stopped engine (storage full, sync failed) still has its socket.
 */
export function connectionOf(state: string): { conn: ConnState; phase: EnginePhase } {
  switch (state) {
    case 'online':
    case 'syncing':
      return { conn: state, phase: state };
    case 'storage_full':
    case 'sync_failed':
      return { conn: 'online', phase: state };
    case 'connecting':
    case 'off':
      return { conn: state, phase: 'online' };
    default:
      return { conn: 'offline', phase: 'online' };
  }
}

export type ChatBanner = null | 'waiting_network' | 'storage_full' | 'sync_failed';

/**
 * R2: "Waiting for network" is per chat and shows only while that chat has unsent rows and no connection; with nothing
 * pending only the connection status shows. A stopped engine (storage full, sync failed) says so before anything else.
 */
export function chatBanner(conn: ConnState, phase: EnginePhase, pending: number): ChatBanner {
  if (phase === 'storage_full' || phase === 'sync_failed') return phase;
  return pending > 0 && (conn === 'offline' || conn === 'connecting') ? 'waiting_network' : null;
}

export const BANNER_COPY: Record<NonNullable<ChatBanner>, string> = {
  waiting_network: 'Waiting for network',
  storage_full: 'Storage full',
  sync_failed: 'Chat could not catch up with the server. Sign out and in again.',
};

/** R3: a RATE_LIMITED shorter than this shows only 🕒; the toast is for a wait the sender would notice. */
export const RATE_LIMIT_TOAST_MS = 3_000;

export type Toast = { kind: 'too_fast'; convId: number } | { kind: 'rate_limited'; convId: number; retryAfterMs: number };

/** The toast's headline: the two kinds say different things, so the sender knows what to do next. */
export const TOAST_COPY: Record<Toast['kind'], string> = { too_fast: 'Slow down', rate_limited: 'Sending too fast' };

/** The toast's second line. too_fast = the per-chat pending cap (R5); rate_limited = the server's wait, in whole seconds. */
export function toastDetail(toast: Toast): string {
  if (toast.kind === 'too_fast') return `${MAX_PENDING_PER_CHAT} messages are still sending. Your text is kept, send again in a moment.`;
  return `You can send again in ${Math.max(1, Math.ceil(toast.retryAfterMs / 1000))} s.`;
}

export function toastFor(
  ev: { type: 'sendRefused'; convId: number; reason: 'too_fast' } | { type: 'sendState'; convId: number; state: SendState; retryAfterMs?: number },
): Toast | null {
  if (ev.type === 'sendRefused') return { kind: 'too_fast', convId: ev.convId };
  if (ev.state === 'rate_limited' && (ev.retryAfterMs ?? 0) >= RATE_LIMIT_TOAST_MS) return { kind: 'rate_limited', convId: ev.convId, retryAfterMs: ev.retryAfterMs! };
  return null;
}

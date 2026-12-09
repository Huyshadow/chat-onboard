import type { ConvState, ReceiptRow } from '@shared/domain/chat-domain';
import type { Receipt } from './chat-engine';
import type { OutboxEntry } from './persistence';

/** getDifference after this long without one (spec §6.3 triggers: idle 15 min). */
export const IDLE_DIFFERENCE_MS = 15 * 60_000;
/** An ACK without pts (its log rows were pruned): getDifference after this long (spec §6.1). */
export const ACK_NO_PTS_MS = 500;

/** Final getDifference failures: `session_ended` ends the session (G3), the rest stop catch-up. */
export type Stopped = 'session_ended' | 'storage_full' | 'sync_failed';

export const isFinalKind = (err: unknown): err is { kind: string; retryable: boolean } =>
  err !== null && typeof err === 'object' && 'kind' in err && typeof err.kind === 'string' && 'retryable' in err && err.retryable === false;

export const copyConvs = (convs: Map<number, ConvState>) => new Map([...convs].map(([id, state]) => [id, { ...state }]));
export const copyOutbox = (outbox: Map<string, OutboxEntry>) =>
  new Map([...outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }]));

export const rowOf = (r: { convId: number } & Receipt): ReceiptRow => ({ convId: r.convId, userId: r.user, deliveredId: r.deliveredId, readId: r.readId, readAt: r.readAt });

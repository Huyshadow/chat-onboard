import type { z } from 'zod';
import type { Receipt } from '@chat/application/chat-engine';
import type { Update } from '@chat/application/inbound-queue';
import type { StoredMessage } from '@shared/domain/chat-domain';
import { deviceIdentity, readCapped } from '../media/media-api';
import { messageFromWire, reactionsFromWire, updateFromWire } from './engine';
import { DifferenceResult, HistoryResult } from './protocol';

// getDifference and history over HTTP (v5, spec §6.1, F5, F6, F8), on the core's public base next to /media
// (HELLO_OK.media). SRC/backend internal/core/adapters/http/chat/difference.go is the other side.

export const DIFFERENCE_TIMEOUT_MS = 10_000;
/** The server cuts a page at 1000 updates or 512 KB, but one update past that still goes out (a page is never empty). */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** Mirrors the server's floor (Retry-After is at least 1 s) and caps what a broken server can make us wait. */
const RETRY_AFTER_MIN_MS = 1_000;
const RETRY_AFTER_MAX_MS = 60_000;
/** SRC/backend proto.HeaderDifferenceContinue: a call after a more=true page, which the server does not rate-limit (F5). */
export const DIFFERENCE_CONTINUE_HEADER = 'X-Difference-Continue';

export type DifferenceErrorKind = 'bad_request' | 'forbidden' | 'not_found' | 'session_ended' | 'unavailable';

/** retryable: the same request may be sent again (503 "retry", a timeout, a dropped socket, a broken answer). Every other kind is final. */
export class DifferenceError extends Error {
  constructor(
    readonly kind: DifferenceErrorKind,
    readonly status: number | null,
  ) {
    super(`difference ${kind}${status === null ? '' : ` (${status})`}`);
    this.name = 'DifferenceError';
  }

  get retryable(): boolean {
    return this.kind === 'unavailable';
  }
}

// 404: no such route on this base (a wrong HELLO_OK.media, an old core): resending cannot help.
const KIND_BY_STATUS: Record<number, DifferenceErrorKind> = { 400: 'bad_request', 401: 'session_ended', 403: 'forbidden', 404: 'not_found' };

/** One conversation of a too_far snapshot: its head and my read cursor (F6). */
/** `lastTs` is the last message's time (Unix ms, 0 when empty): recency, since `lastServerId` only counts messages. */
export interface ConvHead { convId: number; lastServerId: number; readId: number; lastTs: number }

export interface DifferencePage {
  /** In pts order, in the inbound queue's shape. */
  updates: Update[];
  /** The last update's pts, or the user's current pts when nothing is newer. */
  pts: number;
  /** Call again from `pts`; that call is sent as a continuation. */
  more: boolean;
  /** Set instead of updates when the client is too far behind (or ahead): rebuild from this snapshot. */
  tooFar?: { pts: number; convs: ConvHead[] };
  /** The other members' current cursors in the conversations this page touches (state, not log entries). */
  receipts: ({ convId: number } & Receipt)[];
}

/** One message's reacts from a history page (F8): what `observeMessage` takes, so nothing already there replays. */
export interface HistoryReactions { convId: number; serverId: number; rows: { userId: string; reactKey: string; count: number }[]; reactionRev: number }

export interface HistoryPage {
  /** Oldest first. */
  messages: StoredMessage[];
  /** One entry per message that carried a reaction_revision. */
  reactions: HistoryReactions[];
  /** The other members' cursors: on the first page (no `before`) only. */
  receipts: Receipt[];
}

export interface DifferenceApi {
  /**
   * GET /difference?pts=. A 429 resolves to `{ retryAfterMs }` (Retry-After seconds × 1000); the retry is the same call.
   * A call from the pts a more=true page ended at carries X-Difference-Continue: 1. Other failures reject with a
   * DifferenceError.
   */
  getDifference(pts: number): Promise<DifferencePage | { retryAfterMs: number }>;
  /** GET /history?conv_id=&before=: up to 50 messages below `before` (the newest when omitted). */
  history(convId: number, before?: number): Promise<HistoryPage>;
  /** Forgets a more=true page, so the next call starts a new loop: for a fresh inbound queue. */
  reset(): void;
}

export interface DifferenceClientOptions {
  /** HELLO_OK.media: the core's public HTTP base. */
  base: string;
  user: string;
  device: string;
  /** The device's access token, asked for before every request (Bearer, like /media). */
  token?: () => Promise<string>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function createDifferenceClient(opts: DifferenceClientOptions): DifferenceApi {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DIFFERENCE_TIMEOUT_MS;
  const identity = deviceIdentity(opts, () => new DifferenceError('session_ended', null));
  // The pts a more=true page ended at: a call from exactly there continues that loop. Cleared by a page with more=false,
  // so a later call (a rewind after a failed save, a new trigger) starts a new, rate-limited loop.
  let continueFrom: number | null = null;

  async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    const all = { ...headers, ...await identity() };
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    try {
      // redirect: 'error': a 3xx would carry the identity headers to wherever it pointed.
      return await doFetch(`${opts.base}${path}`, { method: 'GET', headers: all, signal, redirect: 'error' });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new DifferenceError('unavailable', null);
    }
  }

  async function fail(res: Response): Promise<never> {
    await res.body?.cancel();
    throw new DifferenceError(KIND_BY_STATUS[res.status] ?? 'unavailable', res.status);
  }

  async function json<S extends z.ZodType>(res: Response, schema: S): Promise<z.output<S>> {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(await readCapped(res, MAX_PAGE_BYTES)));
    } catch {
      // The caller gave up mid-body: theirs to see, exactly as get() rethrows it, not a server failure to retry.
      if (opts.signal?.aborted) throw opts.signal.reason;
      throw new DifferenceError('unavailable', res.status);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new DifferenceError('unavailable', res.status);
    return parsed.data;
  }

  async function difference(pts: number): Promise<DifferencePage | { retryAfterMs: number }> {
    const continued = continueFrom === pts;
    const res = await get(`/difference?pts=${pts}`, continued ? { [DIFFERENCE_CONTINUE_HEADER]: '1' } : {});
    if (res.status === 429) {
      await res.body?.cancel();
      const secs = Number(res.headers.get('Retry-After'));
      const ms = Number.isFinite(secs) ? secs * 1000 : 0;
      return { retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, ms)) };
    }
    if (!res.ok) return fail(res);
    const page = await json(res, DifferenceResult);
    continueFrom = page.more ? page.pts : null;
    const tooFar = page.too_far;
    return {
      updates: (page.updates ?? []).map(updateFromWire),
      pts: page.pts,
      more: page.more,
      ...(tooFar && { tooFar: { pts: tooFar.pts, convs: (tooFar.convs ?? []).map((h) => ({ convId: h.conv_id, lastServerId: h.last_server_id, readId: h.read_id, lastTs: h.last_ts ?? 0 })) } }),
      receipts: (page.receipts ?? []).map((r) => ({ convId: r.conv_id, user: r.user, deliveredId: r.delivered_id, readId: r.read_id, readAt: r.read_at > 0 ? r.read_at : null })),
    };
  }

  return {
    async getDifference(pts) {
      try {
        const page = await difference(pts);
        // A 429 ends the loop it answered (a continuation is never limited, so it was a new loop anyway).
        if (!('updates' in page)) continueFrom = null;
        return page;
      } catch (err) {
        // Only a retryable failure keeps the loop: its retry is still the same continuation. A final error or an abort
        // ends it, so a later call from the same pts is a new, rate-limited loop.
        if (!(err instanceof DifferenceError && err.retryable)) continueFrom = null;
        throw err;
      }
    },

    reset() {
      continueFrom = null;
    },

    async history(convId, before) {
      const res = await get(`/history?conv_id=${convId}${before === undefined ? '' : `&before=${before}`}`);
      if (!res.ok) return fail(res);
      const page = await json(res, HistoryResult);
      // An answer for another conversation is a broken server, not a page of this one.
      if (page.conv_id !== convId) throw new DifferenceError('unavailable', res.status);
      const wire = page.messages ?? [];
      const reactions: HistoryReactions[] = [];
      for (const m of wire) {
        if (m.reaction_revision === undefined) continue;
        reactions.push({ convId, serverId: m.server_id, rows: reactionsFromWire(m) ?? [], reactionRev: Number(m.reaction_revision) });
      }
      return {
        messages: wire.map((m) => messageFromWire(m, convId)),
        reactions,
        receipts: (page.receipts ?? []).map((r) => ({ user: r.user, deliveredId: r.delivered_id, readId: r.read_id, readAt: r.read_at > 0 ? r.read_at : null })),
      };
    },
  };
}

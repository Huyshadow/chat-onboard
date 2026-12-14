// pending_reacts: the ops this device's store does not hold yet, kept in the Page's localStorage. An op the server has not ACKed is
// resent after a restart with the same client_react_id, the same content and the same order; an ACKed one (`ackSeq`) is never resent,
// it stays drawn until the store has read its log row. The Page owns this key; the Engine never sees it.
// localStorage can be missing or throw (private window, blocked site data, quota). Then the store keeps working in
// memory: ops still send, they just do not survive a restart. Each of these is logged (`observe`), never swallowed: a corrupt value
// (`react.pending_corrupt`), entries that are not ops (`react.pending_dropped_invalid`), a save that throws (`react.pending_save_failed`).

import { PENDING_REACT_TTL_MS } from '@shared/limits';
import { noopObserver, type ReactObserver } from '@shared/observe/event';

// An op older than this is dropped, sent or not.
export { PENDING_REACT_TTL_MS };

export interface PendingOp {
  clientReactId: string;
  conv: number;
  /** NULL while the message itself is not ACKed yet (A2): the op waits until the message ACK gives it its server_id. */
  serverId: number | null;
  /** My own unsent message's id, so the message ACK can map it to its server_id. */
  clientMsgId?: string;
  op: 'add' | 'clear';
  /** The react_key. `clear` without it removes all of mine on the message. */
  emoji?: string;
  /** Kept so a resend is byte-for-byte the first batch (a long press stays a long press). */
  effect?: 'big';
  /** Tap time (ms), for the 1-day give-up. */
  at: number;
  /** False until the first transmission. Missing on older saved operations. */
  attempted?: boolean;
  /** Tap order, strictly increasing within a device: ops go out in this order, also after a reload. */
  seq: number;
  /** The log seq the ACK gave it (A8): sent and kept by the server, drawn until the store reads the message at this seq or later. */
  ackSeq?: number;
}

/** The part of the Web Storage API this store uses; `window.localStorage` fits it. */
export interface PendingReactsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PendingReacts {
  /** The ops in tap order (by `seq`), without those older than 1 day (the drop is saved). */
  load(now: number): PendingOp[];
  /** Adds an op, or replaces the one with the same id in place. */
  put(t: PendingOp): void;
  remove(ids: readonly string[]): void;
  /** The message ACK gave my unsent message its server_id: fill it into the ops waiting on it. */
  mapMessage(clientMsgId: string, serverId: number): void;
  /** Logout (G2): drop this user's and device's key. */
  clear(): void;
}

/** One localStorage key per user and device (§8.5). */
export const pendingReactsKey = (user: string, device: string): string => `pending_reacts:${user}:${device}`;

function isOp(v: unknown): v is PendingOp {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.clientReactId === 'string' &&
    typeof t.conv === 'number' &&
    (t.serverId === null || typeof t.serverId === 'number') &&
    (t.clientMsgId === undefined || typeof t.clientMsgId === 'string') &&
    (t.op === 'add' || t.op === 'clear') &&
    (t.emoji === undefined || typeof t.emoji === 'string') &&
    // An add names its react.
    (t.op === 'clear' || typeof t.emoji === 'string') &&
    (t.effect === undefined || t.effect === 'big') &&
    typeof t.at === 'number' &&
    (t.attempted === undefined || typeof t.attempted === 'boolean') &&
    typeof t.seq === 'number' &&
    // An ACKed op names its message.
    (t.ackSeq === undefined || (typeof t.ackSeq === 'number' && typeof t.serverId === 'number'))
  );
}

export interface PendingReactsDeps {
  /** The test harness's observer; absent: nothing is emitted. */
  observe?: ReactObserver;
}

export function createPendingReacts(storage: PendingReactsStorage | null, key: string, deps: PendingReactsDeps = {}): PendingReacts {
  const observe = deps.observe ?? noopObserver;
  // Memory is the working copy; localStorage is only where it survives a restart. It is read once, on first use.
  let ops: PendingOp[] | null = null;

  const readStored = (): PendingOp[] => {
    let raw: string | null | undefined;
    try {
      raw = storage?.getItem(key);
    } catch {
      // Blocked: start in memory.
      return [];
    }
    if (raw == null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      observe.emit('react.pending_corrupt', { bytes: raw.length });
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const kept = parsed.filter(isOp);
    if (kept.length !== parsed.length) observe.emit('react.pending_dropped_invalid', { dropped: parsed.length - kept.length });
    return kept;
  };

  const current = (): PendingOp[] => (ops ??= readStored());

  const save = (next: PendingOp[]) => {
    ops = next;
    const json = next.length === 0 ? '' : JSON.stringify(next);
    try {
      if (next.length === 0) storage?.removeItem(key);
      else storage?.setItem(key, json);
    } catch (err) {
      // Blocked or full: keep going in memory.
      observe.emit('react.pending_save_failed', { ops: next.length, bytes: json.length, error: err instanceof Error ? err.name : typeof err });
    }
  };

  return {
    load(now) {
      const all = current();
      const kept = all.filter((t) => now - t.at <= PENDING_REACT_TTL_MS);
      if (kept.length !== all.length) save(kept);
      return kept.map((t) => ({ ...t })).sort((a, b) => a.seq - b.seq);
    },
    put(t) {
      const all = current();
      const i = all.findIndex((x) => x.clientReactId === t.clientReactId);
      save(i < 0 ? [...all, { ...t }] : all.map((x, j) => (j === i ? { ...t } : x)));
    },
    remove(ids) {
      const drop = new Set(ids);
      const all = current();
      const kept = all.filter((t) => !drop.has(t.clientReactId));
      if (kept.length !== all.length) save(kept);
    },
    mapMessage(clientMsgId, serverId) {
      const all = current();
      if (!all.some((t) => t.clientMsgId === clientMsgId && t.serverId === null)) return;
      save(all.map((t) => (t.clientMsgId === clientMsgId && t.serverId === null ? { ...t, serverId } : t)));
    },
    clear() {
      ops = [];
      try {
        storage?.removeItem(key);
      } catch {
        // Nothing more to do: memory is already empty.
      }
    },
  };
}

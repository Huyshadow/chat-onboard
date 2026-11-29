// pending_reacts (§6.5, §8.5): the taps the server has not ACKed yet, kept in the Page's localStorage so a restart
// can resend them with the same client_react_id (A8). The Page owns this key; the Engine never sees it.
// localStorage can be missing or throw (private window, blocked site data, quota). Then the store keeps working in
// memory: taps still send, they just do not survive a restart.

import { PENDING_REACT_TTL_MS } from '@shared/limits';

// A tap older than this is dropped, sent or not (§6.5 "pending taps are dropped after 1 day").
export { PENDING_REACT_TTL_MS };

export interface PendingTap {
  clientReactId: string;
  convId: number;
  /** NULL while the message itself is not ACKed yet (F7): the tap waits in A4 until the gate opens. */
  serverId: number | null;
  /** My own unsent message's id, so the message ACK can map it to its server_id (F7). */
  clientMsgId?: string;
  /** null for `clear` (remove all my reacts on the message, R6). */
  reactKey: string | null;
  op: 'add' | 'clear';
  effect?: 'big';
  /** Tap time (ms). Taps keep the order they were made in. */
  at: number;
}

/** The part of the Web Storage API this store uses; `window.localStorage` fits it. */
export interface PendingReactsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PendingReacts {
  /** The taps in tap order, without those older than 1 day (the drop is saved). */
  load(now: number): PendingTap[];
  /** Adds a tap at the end, or replaces the one with the same id in place. */
  put(t: PendingTap): void;
  remove(ids: readonly string[]): void;
  /** The message ACK gave my unsent message its server_id: fill it into the taps waiting on it (F7). */
  mapMessage(clientMsgId: string, serverId: number): void;
  /** Logout (G2): drop this user's and device's key. */
  clear(): void;
}

/** One localStorage key per user and device (§8.5). */
export const pendingReactsKey = (user: string, device: string): string => `pending_reacts:${user}:${device}`;

function isTap(v: unknown): v is PendingTap {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.clientReactId === 'string' &&
    typeof t.convId === 'number' &&
    (t.serverId === null || typeof t.serverId === 'number') &&
    (t.clientMsgId === undefined || typeof t.clientMsgId === 'string') &&
    (t.reactKey === null || typeof t.reactKey === 'string') &&
    (t.op === 'add' || t.op === 'clear') &&
    (t.effect === undefined || t.effect === 'big') &&
    typeof t.at === 'number'
  );
}

export function createPendingReacts(storage: PendingReactsStorage | null, key: string): PendingReacts {
  // Memory is the working copy; localStorage is only where it survives a restart. It is read once, on first use.
  let taps: PendingTap[] | null = null;

  const readStored = (): PendingTap[] => {
    try {
      const raw = storage?.getItem(key);
      if (raw == null) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isTap) : [];
    } catch {
      return [];
    }
  };

  const current = (): PendingTap[] => (taps ??= readStored());

  const save = (next: PendingTap[]) => {
    taps = next;
    try {
      if (next.length === 0) storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify(next));
    } catch {
      // Blocked or full: keep going in memory.
    }
  };

  return {
    load(now) {
      const all = current();
      const kept = all.filter((t) => now - t.at <= PENDING_REACT_TTL_MS);
      if (kept.length !== all.length) save(kept);
      return kept.map((t) => ({ ...t }));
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
      taps = [];
      try {
        storage?.removeItem(key);
      } catch {
        // Nothing more to do: memory is already empty.
      }
    },
  };
}

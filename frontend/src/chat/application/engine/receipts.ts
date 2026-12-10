import type { ReceiptRow } from '@shared/domain/chat-domain';
import { DELIVERED_BATCH_MS, DELIVERED_MAX_CHATS, READ_DEBOUNCE_MS } from '@shared/limits';

export { DELIVERED_BATCH_MS, DELIVERED_MAX_CHATS, READ_DEBOUNCE_MS };

export interface ReceiptsDeps {
  send(f: { type: 'delivered'; items: { convId: number; upTo: number }[] } | { type: 'read'; convId: number; upTo: number }): void;
  /** How far DELIVERED and READ may go in a chat: its committed last_msg_id, or null while they are held (a pts gap of any kind, F9). */
  limit(convId: number): number | null;
  /** Rows for conv_receipts: the write queue, next flush. */
  save(rows: ReceiptRow[]): void;
  changed(convId: number): void;
  schedule(fn: () => void, ms: number): () => void;
}

export interface Receipts {
  /** After a pts tx: owe DELIVERED for these chats (sent up to their last_msg_id, batched). */
  committed(convIds: number[]): void;
  /** The getDifference loop is done: DELIVERED for every chat now. */
  caughtUp(): void;
  /**
   * The user has read this chat: my read id goes to its last_msg_id at once, READ follows after 300 ms. While held, it waits
   * for `released`. Returns my read id.
   */
  markRead(convId: number): number;
  /** The hold is over (the gap closed): owed DELIVERED goes out and held reads are taken. Returns the chats whose read id rose. */
  released(): number[];
  /** READ_ACK: the server wrote my READ, nothing is owed for it any more. */
  readAcked(convId: number, upTo: number): void;
  /** A `read` update from my other device: my read id rises, no READ is sent. */
  myRead(convId: number, upTo: number): void;
  /** RECEIPT frames and getDifference/history receipts of the other members; older or equal rows change nothing. */
  peers(rows: ReceiptRow[]): void;
  online(): void;
  offline(): void;
  /** The other members' rows of a chat (copies, ordered by user), for the per-member ticks (G12). */
  members(convId: number): ReceiptRow[];
  /** Hands the rows waiting for the next flush to `save` now. */
  flush(): void;
}

const key = (convId: number, userId: string) => `${convId}:${userId}`;

/**
 * The receipts rule, pure: what to tell the server (DELIVERED, READ) and what to keep of the others' receipts.
 * Everything only goes up: delivered, read and read_at, in memory and in the rows it hands to `save`. A read implies
 * delivered. DELIVERED and READ never pass the chat's committed last_msg_id and wait while a gap is open. Others' receipts are best-effort (F2a): nothing
 * here is retried except a READ that was not acked, which is sent again when the link is back.
 */
export function createReceipts(deps: ReceiptsDeps, me: string, initial: ReceiptRow[]): Receipts {
  const mine = new Map<number, ReceiptRow>();
  const others = new Map<string, ReceiptRow>();
  for (const r of initial) {
    if (r.userId === me) mine.set(r.convId, { ...r });
    else others.set(key(r.convId, r.userId), { ...r });
  }
  // Chats this device knows: the ones with a row of mine, and every chat a commit named.
  const known = new Set<number>(mine.keys());
  // What was told: DELIVERED up to this id (a READ covers it too).
  const told = new Map<number, number>([...mine].map(([c, r]) => [c, r.deliveredId]));
  const owedDelivered = new Set<number>();
  // markRead while held: taken on `released`.
  const heldRead = new Set<number>();
  // A READ is owed until READ_ACK: sent after the debounce, and again after a reconnect.
  const owedRead = new Map<number, number>();
  const readTimers = new Map<number, () => void>();
  let deliveredTimer: (() => void) | undefined;
  let saveTimer: (() => void) | undefined;
  const pendingSave = new Map<string, ReceiptRow>();
  let connected = false;

  function queueSave(row: ReceiptRow): void {
    pendingSave.set(key(row.convId, row.userId), { ...row });
    saveTimer ??= deps.schedule(flush, 0);
  }

  function flush(): void {
    saveTimer?.();
    saveTimer = undefined;
    if (pendingSave.size === 0) return;
    const rows = [...pendingSave.values()];
    pendingSave.clear();
    deps.save(rows);
  }

  /** Never backwards: delivered, read and read_at only go up; a read implies delivered; a null read_at never replaces a real one. */
  function merge(old: ReceiptRow | undefined, r: ReceiptRow): ReceiptRow {
    const readId = Math.max(old?.readId ?? 0, r.readId);
    return {
      convId: r.convId,
      userId: r.userId,
      deliveredId: Math.max(old?.deliveredId ?? 0, r.deliveredId, readId),
      readId,
      readAt: old && r.readId <= old.readId ? old.readAt : (r.readAt ?? old?.readAt ?? null),
    };
  }

  function flushDelivered(all: boolean): void {
    deliveredTimer?.();
    deliveredTimer = undefined;
    if (!connected) return;
    const items: { convId: number; upTo: number }[] = [];
    const held: number[] = [];
    for (const convId of [...(all ? known : owedDelivered)].sort((a, b) => a - b)) {
      // Up to the committed last_msg_id only, and nothing while a gap is open: a row above a hole is not "delivered".
      const upTo = deps.limit(convId);
      if (upTo === null) { held.push(convId); continue; }
      if (upTo > (told.get(convId) ?? 0)) {
        told.set(convId, upTo);
        items.push({ convId, upTo });
      }
    }
    owedDelivered.clear();
    for (const convId of held) owedDelivered.add(convId);
    for (let i = 0; i < items.length; i += DELIVERED_MAX_CHATS) deps.send({ type: 'delivered', items: items.slice(i, i + DELIVERED_MAX_CHATS) });
  }

  function sendRead(convId: number): void {
    readTimers.get(convId)?.();
    readTimers.delete(convId);
    const upTo = owedRead.get(convId);
    if (upTo !== undefined && connected) deps.send({ type: 'read', convId, upTo });
  }

  /** My own row rises to `upTo` (read implies delivered); true when it moved. */
  function raiseMine(convId: number, upTo: number): boolean {
    const old = mine.get(convId);
    if (upTo <= (old?.readId ?? 0)) return false;
    const next = merge(old, { convId, userId: me, deliveredId: upTo, readId: upTo, readAt: null });
    mine.set(convId, next);
    known.add(convId);
    told.set(convId, Math.max(told.get(convId) ?? 0, upTo));
    queueSave(next);
    return true;
  }

  const receipts: Receipts = {
    committed(convIds) {
      for (const convId of convIds) {
        known.add(convId);
        owedDelivered.add(convId);
      }
      if (connected && owedDelivered.size > 0) deliveredTimer ??= deps.schedule(() => flushDelivered(false), DELIVERED_BATCH_MS);
    },
    caughtUp() {
      flushDelivered(true);
    },
    markRead(convId) {
      const upTo = deps.limit(convId);
      if (upTo === null) {
        heldRead.add(convId);
        return mine.get(convId)?.readId ?? 0;
      }
      heldRead.delete(convId);
      if (raiseMine(convId, upTo)) {
        owedRead.set(convId, upTo);
        if (connected && !readTimers.has(convId)) readTimers.set(convId, deps.schedule(() => sendRead(convId), READ_DEBOUNCE_MS));
        deps.changed(convId);
      }
      return mine.get(convId)?.readId ?? 0;
    },
    released() {
      const rose: number[] = [];
      for (const convId of [...heldRead].sort((a, b) => a - b)) {
        const before = mine.get(convId)?.readId ?? 0;
        if (receipts.markRead(convId) > before) rose.push(convId);
      }
      if (connected && owedDelivered.size > 0) deliveredTimer ??= deps.schedule(() => flushDelivered(false), DELIVERED_BATCH_MS);
      return rose;
    },
    readAcked(convId, upTo) {
      if ((owedRead.get(convId) ?? Infinity) <= upTo) {
        owedRead.delete(convId);
        readTimers.get(convId)?.();
        readTimers.delete(convId);
      }
    },
    myRead(convId, upTo) {
      if (!raiseMine(convId, upTo)) return;
      // Another device already read this far: a READ of mine that waits below it is pointless.
      if ((owedRead.get(convId) ?? Infinity) <= upTo) {
        owedRead.delete(convId);
        readTimers.get(convId)?.();
        readTimers.delete(convId);
      }
      deps.changed(convId);
    },
    peers(rows) {
      const changed = new Set<number>();
      for (const r of rows) {
        if (r.userId === me) continue;
        const k = key(r.convId, r.userId);
        const old = others.get(k);
        const next = merge(old, r);
        if (old && next.deliveredId === old.deliveredId && next.readId === old.readId && next.readAt === old.readAt) continue;
        others.set(k, next);
        queueSave(next);
        changed.add(r.convId);
      }
      for (const convId of changed) deps.changed(convId);
    },
    online() {
      connected = true;
      for (const convId of owedRead.keys()) if (!readTimers.has(convId)) sendRead(convId);
      if (owedDelivered.size > 0) deliveredTimer ??= deps.schedule(() => flushDelivered(false), DELIVERED_BATCH_MS);
    },
    offline() {
      connected = false;
      deliveredTimer?.();
      deliveredTimer = undefined;
      for (const cancel of readTimers.values()) cancel();
      readTimers.clear();
    },
    members(convId) {
      return [...others.values()].filter((r) => r.convId === convId).sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)).map((r) => ({ ...r }));
    },
    flush,
  };
  return receipts;
}

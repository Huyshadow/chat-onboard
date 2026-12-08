import type { ConvReceiptRow, ConvRow, MessageRow } from '../indexeddb-schema';

/** Where the unread count is kept and who "I" am: the others' messages are counted (G6). */
export interface UnreadScope {
  messages: IDBObjectStore;
  keyRange: typeof IDBKeyRange;
  me: string;
  /** `convReceipts`: my row there is my read id (v7). */
  receipts: IDBObjectStore;
}

/**
 * G6: counts the others' messages above `readSeq` inside the caller's transaction (recalled ones not, G5). Requests run in the
 * order they are placed, so the count sees every add, delete and put placed before it.
 */
function countUnread(scope: UnreadScope, convId: number, readSeq: number, done: (n: number) => void): void {
  let n = 0;
  const request = scope.messages.index('byServer').openCursor(scope.keyRange.bound([convId, 0], [convId, []]));
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) { done(n); return; }
    const row = cursor.value as MessageRow;
    if (!row.recalled && row.sender !== scope.me && row.serverId !== undefined && row.serverId > readSeq) n += 1;
    cursor.continue();
  };
}

/** What a receipts row becomes: delivered, read and read_at only go up, a read implies delivered, a null read_at never replaces a real one. */
function mergeReceiptRow(old: ConvReceiptRow | undefined, r: ConvReceiptRow): ConvReceiptRow {
  const readId = Math.max(old?.readId ?? 0, r.readId);
  return {
    convId: r.convId,
    userId: r.userId,
    deliveredId: Math.max(old?.deliveredId ?? 0, r.deliveredId, readId),
    readId,
    readAt: old && r.readId <= old.readId ? old.readAt : (r.readAt ?? old?.readAt ?? null),
  };
}

/** Raises one receipts row in the caller's transaction; `done` runs once the put is placed. */
export function putReceipt(scope: UnreadScope, r: ConvReceiptRow, done: (merged: ConvReceiptRow, rose: boolean) => void): void {
  const request = scope.receipts.get([r.convId, r.userId]) as IDBRequest<ConvReceiptRow | undefined>;
  request.onsuccess = () => {
    const old = request.result;
    const merged = mergeReceiptRow(old, r);
    scope.receipts.put(merged satisfies ConvReceiptRow);
    done(merged, !old || merged.readId > old.readId);
  };
}

/** Writes a conv row with its unread count (above my read id). */
export function putCounted(convs: IDBObjectStore, scope: UnreadScope, next: ConvRow, old: ConvRow | undefined, recount: boolean): void {
  const put = (unread: number) => convs.put({ ...next, unread } satisfies ConvRow);
  if (!recount && old) { put(old.unread ?? 0); return; }
  const mine = scope.receipts.get([next.convId, scope.me]) as IDBRequest<ConvReceiptRow | undefined>;
  mine.onsuccess = () => countUnread(scope, next.convId, mine.result?.readId ?? 0, put);
}

/** Recounts unread of a conversation that has a row (SQLite: an UPDATE that touches nothing otherwise); `done` runs after the put. */
export function recountConv(convs: IDBObjectStore, scope: UnreadScope, convId: number, done: () => void): void {
  const existing = convs.get(convId) as IDBRequest<ConvRow | undefined>;
  existing.onsuccess = () => {
    const old = existing.result;
    if (!old) { done(); return; }
    const mine = scope.receipts.get([convId, scope.me]) as IDBRequest<ConvReceiptRow | undefined>;
    mine.onsuccess = () => countUnread(scope, convId, mine.result?.readId ?? 0, (unread) => {
      const put = convs.put({ ...old, unread } satisfies ConvRow);
      put.onsuccess = done;
    });
  };
}

/**
 * Raises a conv row's view columns (cursor, lastSeq), and my read id (my own
 * `convReceipts` row) to `readSeq`. They only go up, so a snapshot captured before an applyUpdates landed cannot undo it.
 * Unread is recounted when my read id rises or `recount` says rows changed.
 */
export function putConvRow(convs: IDBObjectStore, scope: UnreadScope, row: { convId: number; cursor: number; lastSeq: number; readSeq: number }, recount = false): void {
  const existing = convs.get(row.convId) as IDBRequest<ConvRow | undefined>;
  existing.onsuccess = () => {
    const old = existing.result;
    const next: ConvRow = {
      convId: row.convId,
      cursor: Math.max(old?.cursor ?? 0, row.cursor),
      lastSeq: Math.max(old?.lastSeq ?? 0, row.lastSeq),
    };
    if (row.readSeq > 0) {
      putReceipt(scope, { convId: row.convId, userId: scope.me, deliveredId: row.readSeq, readId: row.readSeq, readAt: null }, (_merged, rose) => putCounted(convs, scope, next, old, recount || rose));
    } else {
      putCounted(convs, scope, next, old, recount);
    }
  };
}

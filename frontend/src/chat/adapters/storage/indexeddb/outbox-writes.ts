import type { AppendBatch } from '@chat/application/engine/persistence';
import type { WriteOp } from '@shared/domain/chat-domain';
import { committed, type ConvRow, type MessageRow } from '../indexeddb-schema';
import type { StoreContext } from './context';
import { storeMessages, type IdbOp, type Key } from './message-rows';
import { isQuota, type WriteOutcome } from './open';
import { putConvRow, putReceipt, recountConv } from './unread';

export async function appendPage(ctx: StoreContext, captured: AppendBatch): Promise<WriteOutcome> {
  const { db, fenced, keyRange, account, guardEpoch, scopeOf } = ctx;
  let tx: IDBTransaction | undefined;
  let finished: Promise<void> | undefined;
  let wasFenced = () => false;
  try {
    tx = db.transaction(fenced ? ['messages', 'messageReacts', 'convLastReact', 'convState', 'convs', 'convReceipts', 'meta'] : ['messages', 'messageReacts', 'convLastReact', 'convState', 'convs', 'convReceipts'], 'readwrite', { durability: 'strict' });
    finished = committed(tx);
    wasFenced = guardEpoch(tx);
    storeMessages(tx, keyRange, captured.messages, account);
    putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId: captured.convId, ...captured.proposed }, true);
    await finished;
    return 'ok';
  } catch {
    try { tx?.abort(); } catch { /* already finished */ }
    finished?.catch(() => undefined);
    return wasFenced() ? 'fenced' : 'failed';
  }
}

/** Resolves every file before any transaction opens: nothing but IDB requests may be awaited inside one. */
export function resolveOps(ctx: StoreContext, ops: WriteOp[]): IdbOp[] | undefined {
  const { sources, log } = ctx;
  const out: IdbOp[] = [];
  for (const o of ops) {
    if (o.op !== 'saveUnsent') { out.push(o); continue; }
    const { attachment, ...row } = o.row;
    if (!attachment) { out.push({ op: 'saveUnsent', row }); continue; }
    const blob = sources.resolve(attachment.source);
    if (!blob) {
      log.error('chat.source_missing', { clientMsgId: o.row.clientMsgId });
      return undefined;
    }
    out.push({ op: 'saveUnsent', row, file: { blob, name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) } });
  }
  return out;
}

/**
 * Places the ops in `tx`, one after the other (each reads the row the previous one wrote). Only my unsent rows change;
 * a sent row is never written back to another status. `markSent` raises the view head like applyUpdates. A write
 * that throws (a browser out of room for a file) aborts the transaction; the returned reader gives that error.
 */
export function placeOps(ctx: StoreContext, tx: IDBTransaction, ops: IdbOp[]): () => unknown {
  const { keyRange, account, scopeOf } = ctx;
  let thrown: unknown;
  const messages = tx.objectStore('messages');
  const myKey = (clientMsgId: string): Key => [account.userId, account.deviceId, clientMsgId];
  const step = (i: number): void => {
    const o = ops[i];
    if (!o) return;
    const next = () => step(i + 1);
    if (o.op === 'markSent') {
      const m = { ...o.message, sender: account.userId, senderDeviceId: o.message.senderDeviceId ?? account.deviceId };
      storeMessages(tx, keyRange, [m], account, () => putConvRow(tx.objectStore('convs'), scopeOf(tx), { convId: m.convId, cursor: m.serverId, lastSeq: m.serverId, readSeq: 0 }, true));
      // The store's own requests are placed first; the next op reads after them.
      const fence = messages.get(myKey(m.clientMsgId ?? ''));
      fence.onsuccess = next;
      return;
    }
    if (o.op === 'receipts') {
      // Rows one after another, each with the recount of my chat (G6), so the next op sees the finished work.
      const scope = scopeOf(tx);
      const convs = tx.objectStore('convs');
      const row = (n: number): void => {
        const r = o.rows[n];
        if (!r) { next(); return; }
        putReceipt(scope, r, () => { if (r.userId === account.userId) recountConv(convs, scope, r.convId, () => row(n + 1)); else row(n + 1); });
      };
      row(0);
      return;
    }
    const id = o.op === 'saveUnsent' ? o.row.clientMsgId : o.clientMsgId;
    const request = messages.get(myKey(id)) as IDBRequest<MessageRow | undefined>;
    request.onsuccess = () => {
      const old = request.result;
      if (old?.status === 'sent' || (!old && o.op !== 'saveUnsent')) { next(); return; }
      const place = (): IDBRequest => {
        if (o.op === 'saveUnsent') {
          return messages.put({
            convId: o.row.convId, sender: account.userId, senderDeviceId: account.deviceId, clientMsgId: id, status: o.row.status,
            attempts: old ? (old.attempts ?? 0) : o.row.attempts, body: o.row.body, ts: o.row.ts, ...(o.file && { file: o.file }),
          } satisfies MessageRow);
        }
        if (o.op === 'setStatus') return messages.put({ ...old!, status: o.status } satisfies MessageRow);
        if (o.op === 'setAttempts') return messages.put({ ...old!, attempts: o.attempts } satisfies MessageRow);
        return messages.delete(myKey(id));
      };
      let write: IDBRequest;
      try {
        write = place();
      } catch (err) {
        thrown = err;
        tx.abort();
        return;
      }
      write.onsuccess = next;
    };
  };
  step(0);
  return () => thrown;
}

export async function savePage(ctx: StoreContext, convRows: (ConvRow & { readSeq: number })[], ops: IdbOp[]): Promise<WriteOutcome> {
  const { db, guardEpoch, scopeOf } = ctx;
  let thrown: () => unknown = () => undefined;
  let tx: IDBTransaction | undefined;
  let finished: Promise<void> | undefined;
  let wasFenced = () => false;
  try {
    tx = db.transaction(['convs', 'convReceipts', 'meta', 'messages', 'messageReacts', 'convLastReact', 'convState'], 'readwrite', { durability: 'strict' });
    finished = committed(tx);
    wasFenced = guardEpoch(tx);
    const convs = tx.objectStore('convs');
    const scope = scopeOf(tx);
    for (const row of convRows) putConvRow(convs, scope, row);
    thrown = placeOps(ctx, tx, ops);
    await finished;
    return 'ok';
  } catch (err) {
    try { tx?.abort(); } catch { /* already finished */ }
    finished?.catch(() => undefined);
    return wasFenced() ? 'fenced' : isQuota(err) || isQuota(tx?.error) || isQuota(thrown()) ? 'quota' : 'failed';
  }
}

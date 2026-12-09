import { TOTAL_USER } from '@shared/domain/react-state';
import type { StoredMessage, UnsentRow, WriteOp } from '@shared/domain/chat-domain';
import type { ConvStateRow, MessageReactRow, MessageRow, UnsentFile } from '../indexeddb-schema';

export type Account = { userId: string; deviceId: string };
/** A WriteOp with its file resolved to the Blob it is stored as. */
export type IdbOp = Exclude<WriteOp, { op: 'saveUnsent' }> | { op: 'saveUnsent'; row: Omit<UnsentRow, 'attachment'>; file?: UnsentFile };
export type Key = [string, string, string];

/**
 * The row's key (v1 ERD). Absent device: my message is this device's, another sender's ''. Absent client_msg_id (a
 * wire message that did not carry it): '~conv:server_id', unique like [convId, serverId] and never a clock id.
 */
function keyOf(m: StoredMessage, me: Account): Key {
  return [m.sender, m.senderDeviceId ?? (m.sender === me.userId ? me.deviceId : ''), m.clientMsgId ?? `~${m.convId}:${m.serverId}`];
}

/** Keeps the transaction alive when a write only hits a unique key (first write wins), and runs `onConflict`. */
function onConstraint(request: IDBRequest, onConflict?: () => void): void {
  request.onerror = (event) => {
    if (request.error?.name !== 'ConstraintError') return;
    event.preventDefault();
    event.stopPropagation();
    onConflict?.();
  };
}

/**
 * A message row just stored starts at the chat's react cursor: every log row up to it has been folded into `messageReacts` already,
 * whether or not the message existed, so `seq <= reactionRev` stays exact and nothing is applied twice. The who rows the log wrote for
 * it while it was unknown stay only when it is my own message. Runs in the caller's transaction (it needs `convState`, `messageReacts`).
 */
function seedReactions(tx: IDBTransaction, keyRange: typeof IDBKeyRange, me: string, m: StoredMessage): void {
  const states = tx.objectStore('convState');
  const request = states.get(m.convId) as IDBRequest<ConvStateRow | undefined>;
  request.onsuccess = () => {
    const cursor = request.result?.reactLastSeq ?? 0;
    const messages = tx.objectStore('messages');
    if (cursor > 0) {
      const get = messages.index('byServer').get([m.convId, m.serverId]) as IDBRequest<MessageRow | undefined>;
      get.onsuccess = () => {
        const row = get.result;
        if (row) messages.put({ ...row, reactionRev: cursor } satisfies MessageRow);
      };
    }
    if (m.sender === me) return;
    const rows = tx.objectStore('messageReacts').openCursor(keyRange.bound([m.convId, m.serverId], [m.convId, m.serverId, []]));
    rows.onsuccess = () => {
      const c = rows.result;
      if (!c) return;
      const r = c.value as MessageReactRow;
      if (r.userId !== TOTAL_USER && r.userId !== me) c.delete();
      c.continue();
    };
  };
}

/**
 * Stores sent messages. First write wins: a row already stored under its key or its [convId, serverId] is left as it is.
 * My own unsent row (same key) turns sent in place (never a second row); if another row already holds its
 * [convId, serverId] (a copy whose client_msg_id the wire did not carry), the unsent row goes instead. `stored` runs for
 * every row added or turned sent, after the row is seeded with the chat's react cursor (`seedReactions`).
 */
export function storeMessages(tx: IDBTransaction, keyRange: typeof IDBKeyRange, batch: StoredMessage[], me: Account, stored?: (m: StoredMessage) => void): void {
  const messages = tx.objectStore('messages');
  const done = (m: StoredMessage) => {
    seedReactions(tx, keyRange, me.userId, m);
    stored?.(m);
  };
  for (const m of batch) {
    const key = keyOf(m, me);
    const { senderDeviceId: _device, clientMsgId: _id, ...rest } = m;
    // A message carries no reactions of its own: reactionRev starts at the chat's react cursor (seedReactions), reactionPlayedRev at 0.
    const row: MessageRow = { ...rest, senderDeviceId: key[1], clientMsgId: key[2], status: 'sent' };
    if (key[0] !== me.userId || key[1] !== me.deviceId) {
      const add = messages.add(row);
      onConstraint(add);
      add.onsuccess = () => done(m);
      continue;
    }
    const existing = messages.get(key) as IDBRequest<MessageRow | undefined>;
    existing.onsuccess = () => {
      const old = existing.result;
      if (old?.status === 'sent') return;
      const write = old ? messages.put(row) : messages.add(row);
      onConstraint(write, () => { if (old) messages.delete(key); });
      write.onsuccess = () => done(m);
    };
  }
}

/** A sent row as `readHistory` has always returned it: the StoredMessage fields only. */
export function storedOf(row: MessageRow): StoredMessage {
  const { convId, serverId, serverMsgId, sender, clientMsgId, body, ts, attachment } = row;
  return { convId, serverId: serverId!, serverMsgId: serverMsgId ?? '', sender, body, ts, ...(attachment && { attachment }), ...(!clientMsgId.startsWith('~') && { clientMsgId }) };
}

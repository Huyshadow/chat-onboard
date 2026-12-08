import { byClientMsgId, fromUnsentRow, type PersistenceSnapshot } from '@chat/application/engine/persistence';
import type { UnsentRow, UnsentStatus } from '@shared/domain/chat-domain';
import type { BlobSourceRegistry } from '../blob-source-registry';
import { done, type ConvReceiptRow, type ConvRow, type MessageRow } from '../indexeddb-schema';
import type { Account, Key } from './message-rows';

export const copy = (value: PersistenceSnapshot): PersistenceSnapshot => ({
  convs: new Map([...value.convs].map(([id, state]) => [id, { ...state }])),
  outbox: new Map([...value.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
  ids: { last: value.ids.last, recent: new Map(value.ids.recent) },
});

const UNSENT: UnsentStatus[] = ['failed', 'pending', 'uploading'];

/** My unsent rows, by client_msg_id (shorter first, then by text). */
export async function readUnsent(db: IDBDatabase, keyRange: typeof IDBKeyRange, sources: BlobSourceRegistry, me: Account): Promise<UnsentRow[]> {
  const tx = db.transaction('messages', 'readonly');
  const index = tx.objectStore('messages').index('unsent');
  const found = (await Promise.all(UNSENT.map((status) => done(index.getAll(keyRange.bound([status], [status, []])) as IDBRequest<MessageRow[]>)))).flat();
  return found
    .filter((r) => r.sender === me.userId && r.senderDeviceId === me.deviceId)
    .sort((a, b) => byClientMsgId(a.clientMsgId, b.clientMsgId))
    .map((r) => ({
      clientMsgId: r.clientMsgId, convId: r.convId, body: r.body, ts: r.ts, status: r.status as UnsentStatus, attempts: r.attempts ?? 0,
      ...(r.file && { attachment: { source: sources.register(r.file.blob), name: r.file.name, size: r.file.size, mime: r.file.mime, ...(r.file.sha256 && { sha256: r.file.sha256 }), ...(r.file.mediaId && { mediaId: r.file.mediaId }) } }),
    }));
}

/** The highest client_msg_id of my rows from `device`, sent or not; '' when none. */
export async function readMaxClientMsgId(db: IDBDatabase, keyRange: typeof IDBKeyRange, me: Account, device: string): Promise<string> {
  const keys = await done(db.transaction('messages', 'readonly').objectStore('messages').getAllKeys(keyRange.bound([me.userId, device], [me.userId, device, []])));
  let max = '';
  for (const k of keys as Key[]) if (!k[2].startsWith('~') && byClientMsgId(k[2], max) > 0) max = k[2];
  return max;
}

export async function readAll(db: IDBDatabase, keyRange: typeof IDBKeyRange, sources: BlobSourceRegistry, me: Account): Promise<PersistenceSnapshot> {
  const readTx = db.transaction(['convs', 'convReceipts'], 'readonly');
  const convs = await done(readTx.objectStore('convs').getAll() as IDBRequest<ConvRow[]>);
  const mine = await done(readTx.objectStore('convReceipts').getAll() as IDBRequest<ConvReceiptRow[]>);
  const readOf = new Map(mine.filter((r) => r.userId === me.userId).map((r) => [r.convId, r.readId]));
  const unsent = await readUnsent(db, keyRange, sources, me);
  const last = Number(await readMaxClientMsgId(db, keyRange, me, me.deviceId));
  return {
    convs: new Map(convs.map(({ convId, cursor, lastSeq }) => [convId, { cursor, lastSeq, readSeq: readOf.get(convId) ?? 0 }])),
    outbox: new Map(unsent.map((row) => [row.clientMsgId, fromUnsentRow(row)])),
    // Schema v6: the last id is the highest one this device used (its rows); request keys are not kept across a restart.
    ids: { last: Number.isSafeInteger(last) ? last : 0, recent: new Map() },
  };
}

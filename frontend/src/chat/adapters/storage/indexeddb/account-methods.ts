import { MAX_DAL_CONVS } from '@shared/limits';
import type { AccountRow, ConversationRow, ConvReceiptRow, ConvStateRow, MemberRow } from '../indexeddb-schema';
import type { IndexedDbStore } from '../indexeddb-store';
import type { StoreContext } from './context';

/** Small per-account and per-chat tables: members, conversations, the account row (pts, server offset), synced ids and receipts. */
export function accountMethods(ctx: StoreContext): Pick<IndexedDbStore, 'upsertMembers' | 'members' | 'upsertConversations' | 'conversations' | 'loadPts' | 'loadServerOffset' | 'saveServerOffset' | 'loadSyncedIds' | 'saveReceipts' | 'loadReceipts'> {
  const { keyRange, account, read, writeTx, writeQueue } = ctx;
  return {
    async upsertMembers(convId, rows) {
      await writeTx(['members'], (tx) => {
        const store = tx.objectStore('members');
        for (const r of rows) store.put({ convId, userId: r.userId, name: r.name } satisfies MemberRow);
        return () => undefined;
      });
    },
    async members(convId) {
      const rows = await read('members', (s) => s.getAll(keyRange.bound([convId], [convId, []])) as IDBRequest<MemberRow[]>);
      return rows.map(({ userId, name }) => ({ userId, name }));
    },
    async upsertConversations(rows) {
      await writeTx(['conversations'], (tx) => {
        const store = tx.objectStore('conversations');
        for (const row of rows) store.put({ ...row } satisfies ConversationRow);
        return () => undefined;
      });
    },
    conversations() {
      return read('conversations', (s) => s.getAll() as IDBRequest<ConversationRow[]>);
    },
    async loadPts() {
      return (await read('accountStore', (s) => s.get(account.userId) as IDBRequest<AccountRow | undefined>))?.pts ?? 0;
    },
    async loadServerOffset() {
      return (await read('accountStore', (s) => s.get(account.userId) as IDBRequest<AccountRow | undefined>))?.serverOffset ?? 0;
    },
    async saveServerOffset(offsetMs) {
      await writeTx(['accountStore'], (tx) => {
        const accounts = tx.objectStore('accountStore');
        const request = accounts.get(account.userId) as IDBRequest<AccountRow | undefined>;
        request.onsuccess = () => {
          const row = request.result;
          accounts.put({ userId: account.userId, deviceId: row?.deviceId ?? account.deviceId, pts: row?.pts ?? 0, serverOffset: offsetMs } satisfies AccountRow);
        };
        return () => undefined;
      });
    },
    async loadSyncedIds() {
      const rows = await read('convState', (s) => s.getAll() as IDBRequest<ConvStateRow[]>);
      return new Map(rows.filter((r) => r.syncedId > 0).sort((a, b) => a.convId - b.convId).slice(0, MAX_DAL_CONVS).map((r) => [r.convId, r.syncedId]));
    },
    // Receipt rows ride the write queue with the other ops (one transaction per flush).
    saveReceipts(rows) {
      return writeQueue.push({ op: 'receipts', rows });
    },
    async loadReceipts() {
      await writeQueue.flush().catch(() => undefined);
      return read('convReceipts', (s) => s.getAll() as IDBRequest<ConvReceiptRow[]>);
    },
  };
}

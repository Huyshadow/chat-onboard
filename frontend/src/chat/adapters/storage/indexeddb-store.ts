import type { Logger } from '@platform/logger';
import type { ChatHistory } from '@chat/application/sync/history';
import type { ChatPersistence, UnsentStorage } from '@chat/application/engine/persistence';
import type { ReactionCache } from '@chat/application/reactions/reaction-cache';
import type { SyncStorage } from '@chat/application/sync/sync-storage';
import type { ReactLast } from '@shared/domain/chat-view';
import type { BlobSourceRegistry } from './blob-source-registry';
import { accountMethods } from './indexeddb/account-methods';
import { catalogueMethods } from './indexeddb/catalogue-methods';
import { createStoreContext } from './indexeddb/context';
import { historyMethods } from './indexeddb/history-methods';
import { persistenceMethods } from './indexeddb/persistence-methods';
import { reactionMethods } from './indexeddb/reaction-methods';

export interface IndexedDbStoreDeps {
  idb: IDBFactory;
  keyRange: typeof IDBKeyRange;
  dbName: string;
  sources: BlobSourceRegistry;
  log: Logger;
  /** True: bump `meta.writerEpoch` on open and abort any append or save once a newer holder has bumped it again. */
  fenced?: boolean;
  /** The user and device this database belongs to: what `account_store` is keyed and filled with. */
  account?: { userId: string; deviceId: string };
}

export type IndexedDbStore = ChatPersistence & ChatHistory & ReactionCache & SyncStorage & UnsentStorage & {
  /** G6: the stored unread count of every conversation that has a view row. */
  unreadCounts(): Promise<Map<number, number>>;
  /** v12: per conversation, the newest reaction by someone else on a message of mine (the chat list's reaction line and time). */
  reactLatest(): Promise<Map<number, ReactLast>>;
  /** v1/5 (Ruling R5): a custom react upload's file (and a Lottie still) kept by blob key until ready or dismissed. */
  putReactBlob(key: string, blob: Blob): Promise<void>;
  reactBlob(key: string): Promise<Blob | undefined>;
  deleteReactBlobs(keys: string[]): Promise<void>;
  close(): void;
  /** Fires once when another connection (a newer tab, `deleteDatabase`) forces this one closed; never for our own `close()`. */
  onClosed(cb: () => void): () => void;
};

/** Browser chat store. Accepted writes share one queue so a later save cannot rewind an append. */
export async function openIndexedDbStore(deps: IndexedDbStoreDeps): Promise<IndexedDbStore> {
  const ctx = await createStoreContext(deps);
  return {
    ...persistenceMethods(ctx),
    ...historyMethods(ctx),
    ...reactionMethods(ctx),
    ...catalogueMethods(ctx),
    ...accountMethods(ctx),
    close: ctx.close,
    onClosed: ctx.onClosed,
  };
}

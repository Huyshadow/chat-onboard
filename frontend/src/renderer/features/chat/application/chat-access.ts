import type { PageReacts } from './page-reacts';
import type { ChatViewAction, ChatViewEngineEvent, ChatViewMessage, ReactEvent, ChatViewReceipts, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { CachedRow, ViewMessage } from './history-model';
import type { ReactObserver } from '@shared/observe/event';

export type AccessResult<T> = { ok: true; data: T } | { ok: false; error: { code: string } };

export interface HistoryPage {
  messages: ViewMessage[];
  hasMore: boolean;
}

export interface HistoryQuery {
  convId: number;
  beforeSeq?: number;
  limit: number;
}

/** The renderer-side cache as the coordinators and panel see it: an optimisation, never the source of truth. */
export interface ChatCachePort {
  recent(identity: string, convId: number, limit?: number): Promise<CachedRow[]>;
  putMessages(identity: string, messages: readonly ViewMessage[]): Promise<void>;
  loadDraft(identity: string, convId: number): Promise<string>;
  saveDraft(identity: string, convId: number, text: string): Promise<void>;
  clearIdentity(identity: string): Promise<void>;
  close(): void;
}

/** Desktop only: durable history and read marking live in the chat process. */
export interface DesktopChatAccess {
  kind: 'desktop';
  history: {
    messages(query: HistoryQuery): Promise<AccessResult<HistoryPage>>;
    onChanged(listener: (event: { convId: number }) => void): () => void;
    /**
     * History paging (G7) in the chat process: opening a chat (`older` false) or scrolling past the stored rows. The rows
     * land in the database; `messages` reads them.
     */
    fromServer?(query: { convId: number; older: boolean; beforeSeq?: number }): Promise<AccessResult<{ loaded: number; more: boolean }>>;
  };
  read: {
    markRead(convId: number): Promise<unknown>;
    /** The others' receipts; the chat process fetches them on the first ask per connection. */
    receipts?(convId: number): Promise<AccessResult<{ receipts: ChatViewReceipts | null }>>;
  };
  cache: { open(): Promise<ChatCachePort> };
}

/** The harness's hooks on the Page (built only when observing is on): its observer, and where the queue panel reads depths. */
export interface PageObserveHandle {
  observe: ReactObserver | undefined;
  queues: { react?: () => { pending: number; inflight: number }; send?: () => { pending: number; inflight: number } };
  afterPaint(cb: () => void): void;
}

/** Browser only: a polled snapshot and a few actions; no history, cache or drafts. */
export interface BrowserChatAccess {
  kind: 'browser';
  snapshot(convId?: number): Promise<ChatViewSnapshot>;
  action(action: ChatViewAction, convId?: number): Promise<ChatViewSnapshot>;
  /** Every message the page holds, all conversations, unsliced: what the list previews and the search read. */
  loaded(): readonly ChatViewMessage[];
  /** Marks a conversation read up to what this device has, as the desktop does for the conversation on screen. */
  markRead?(convId: number): void;
  /** The tab became visible again: catch up (getDifference). */
  front?(): void;
  /** "Load older" (G7), as the desktop's: rows before `beforeSeq` join the snapshot; `more`: older ones may remain. */
  older?(convId: number, beforeSeq: number): Promise<{ more: boolean }>;
  /** Upload progress by clientMsgId, as the Worker posts it. */
  onProgress?(cb: (p: { clientMsgId: string; done: number; total: number }) => void): () => void;
  /** v1/2: ENGINE_READY, its end, and each chat's unsent count (the page's id clock and R5 count). */
  onEngine?(cb: (e: ChatViewEngineEvent) => void): () => void;
  /** v1/4: what the Worker's engine tells the page's reaction lane. */
  onReact?(cb: (e: ReactEvent) => void): () => void;
  /** v1/4: the page's reaction lane (R8: one per page); the coordinator tells it who is signed in and whether the chat is up. */
  reacts?: PageReacts;
  /** Test harness only: the Page's observer. The coordinator hands it to the sender (`ui.send`) and registers the send queue's depth. */
  observer?: PageObserveHandle;
}

export type ChatAccess = DesktopChatAccess | BrowserChatAccess;

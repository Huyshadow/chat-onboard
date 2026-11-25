import type { ChatViewAction, ChatViewMessage, ChatViewReceipts, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { CachedRow, ViewMessage } from './history-model';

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
  };
  read: {
    markRead(convId: number): Promise<unknown>;
    /** The others' receipts; the chat process fetches them on the first ask per connection. */
    receipts?(convId: number): Promise<AccessResult<{ receipts: ChatViewReceipts | null }>>;
  };
  cache: { open(): Promise<ChatCachePort> };
}

/** Browser only: a polled snapshot and a few actions; no history, cache or drafts. */
export interface BrowserChatAccess {
  kind: 'browser';
  snapshot(convId?: number): Promise<ChatViewSnapshot>;
  action(action: ChatViewAction, convId?: number): Promise<ChatViewSnapshot>;
  newId(): Promise<string>;
  send(action: Extract<ChatViewAction, { type: 'send' }>, convId?: number): Promise<{ snapshot: ChatViewSnapshot; clientMsgId: string }>;
  /** Every message the page holds, all conversations, unsliced: what the list previews and the search read. */
  loaded(): readonly ChatViewMessage[];
  /** Marks a conversation read up to what this device has, as the desktop does for the conversation on screen. */
  markRead?(convId: number): void;
  /** Upload progress by clientMsgId, as the Worker posts it. */
  onProgress?(cb: (p: { clientMsgId: string; done: number; total: number }) => void): () => void;
}

export type ChatAccess = DesktopChatAccess | BrowserChatAccess;

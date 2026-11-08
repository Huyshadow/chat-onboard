import type { StoredMessage } from '@shared/domain/chat-domain';

export interface HistoryPage {
  messages: StoredMessage[];
  hasMore: boolean;
}

export interface ChatHistory {
  /** Sent messages with seq <= the conversation's cursor and seq < beforeSeq, newest `limit` (max CHAT_PAGE), ascending. */
  readHistory(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage>;
}

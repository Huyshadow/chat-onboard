import type { StoredMessage } from '@shared/domain/chat-domain';
import type { MessageReacts } from './react-rows';

export interface HistoryPage {
  messages: StoredMessage[];
  hasMore: boolean;
  /** The stored reactions of the page's messages that have any, by seq, as the desktop's history page carries them. */
  reacts?: Map<number, MessageReacts>;
}

export interface ChatHistory {
  /** Sent messages with seq <= the conversation's cursor and seq < beforeSeq, newest `limit` (max CHAT_PAGE), ascending. */
  readHistory(convId: number, req: { beforeSeq?: number; limit: number }): Promise<HistoryPage>;
}

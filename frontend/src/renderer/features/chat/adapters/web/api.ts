import type { ChatViewMessage } from '@shared/domain/chat-view';
import type { WebChatSnapshot, WebAction } from '@shared/web-chat';

export interface WebChatApi {
  snapshot(convId?: number): Promise<WebChatSnapshot>;
  action(action: WebAction, convId?: number): Promise<WebChatSnapshot>;
  /** Every message the page holds, all conversations, unsliced. The same array until a message changes. */
  loaded(): readonly ChatViewMessage[];
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { trailing } from '@renderer/lib/trailing';
import type { DesktopChatAccess } from '@renderer/features/chat/application/access/chat-access';
import { createConversationCoordinator, type ConversationCoordinator, type LocalSends } from '@renderer/features/chat/application/history/conversation';
import type { ViewMessage } from '@renderer/features/chat/application/history/history-model';
import type { ChatViewReceipts } from '@shared/domain/chat-view';
import { chatMessageFor } from '../../shared/ui-copy';
import type { ScrollAnchor } from '../scroll/useScrollAnchor';

export interface ConversationMessages {
  messages: ViewMessage[];
  hasMore: boolean | null;
  receipts: ChatViewReceipts | null;
  loadOlder(): Promise<void>;
  /** For the Composer: draws a text send at once, before its save. */
  local: LocalSends;
}

/** React binding for the conversation coordinator: state, visibility and scroll refs stay here. */
export function useConversationMessages({
  access,
  identity,
  convId,
  visible,
  scroll,
  onError,
}: {
  access: Pick<DesktopChatAccess, 'history' | 'read'>;
  identity: string;
  convId: number;
  visible: boolean;
  scroll: Pick<ScrollAnchor, 'atBottom' | 'captureAnchor'>;
  onError(message: string): void;
}): ConversationMessages {
  const [messages, setMessages] = useState<ViewMessage[]>([]);
  const [hasMore, setHasMore] = useState<boolean | null>(null);
  const [receipts, setReceipts] = useState<ChatViewReceipts | null>(null);
  const shown = useRef({ messages, hasMore, receipts });
  shown.current = { messages, hasMore, receipts };
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const coordinator = useRef<ConversationCoordinator | null>(null);

  useEffect(() => {
    const current = createConversationCoordinator({
      identity,
      convId,
      history: access.history,
      read: access.read,
      initial: shown.current,
      visible: visibleRef.current,
      page: {
        visible: () => document.visibilityState === 'visible',
        onVisible: (listener) => {
          document.addEventListener('visibilitychange', listener);
          return () => document.removeEventListener('visibilitychange', listener);
        },
      },
      scroll: { atBottom: () => scroll.atBottom.current, captureAnchor: () => scroll.captureAnchor() },
      trailing,
      publish: (state) => {
        setMessages(state.messages);
        setHasMore(state.hasMore);
        setReceipts(state.receipts ?? null);
      },
      onError: (code) => onError(chatMessageFor(code)),
    });
    coordinator.current = current;
    void current.load();
    return () => {
      current.dispose();
      if (coordinator.current === current) coordinator.current = null;
    };
  }, [access, identity, convId, scroll, onError]);

  useEffect(() => {
    coordinator.current?.setVisible(visible);
  }, [visible]);

  const loadOlder = useCallback(() => coordinator.current?.loadOlder() ?? Promise.resolve(), []);
  const local = useMemo<LocalSends>(
    () => ({
      sending: (requestKey, body) => coordinator.current?.sending(requestKey, body),
      saved: (requestKey, clientMsgId) => coordinator.current?.saved(requestKey, clientMsgId),
      refused: (requestKey) => coordinator.current?.refused(requestKey),
    }),
    [],
  );

  return { messages, hasMore, receipts, loadOlder, local };
}

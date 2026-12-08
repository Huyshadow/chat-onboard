import { useEffect, useRef } from 'react';
import { createChatListWatch, type ChatListWatch } from './chat-list-watch';
import { usePageProbe } from '../shared/page-probe-context';
import type { RailRow } from './rail-rows';

/**
 * Harness only: `chat_list.update` whenever a chat's "X reacted to your message" line changes in the list this page draws. With observing off
 * (no page probe) the effect returns at once and nothing is built or kept.
 */
export function useChatListObserve(rows: readonly RailRow[] | null): void {
  const probe = usePageProbe();
  const watch = useRef<{ obs: unknown; w: ChatListWatch } | null>(null);
  useEffect(() => {
    const obs = probe?.observer();
    if (!obs || rows === null) return;
    if (watch.current?.obs !== obs) watch.current = { obs, w: createChatListWatch((u) => obs.emit('chat_list.update', { ...u }), (conv) => probe!.takeConvSignalAt(conv)) };
    watch.current.w.update(rows);
  }, [rows, probe]);
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { desktop } from '../../../lib/desktop';
import { trailing } from '../../../lib/trailing';
import type { ChatCache } from '../cache/cache-db';
import { chatMessageFor } from '../utils/ui-copy';
import { fromCache, mergeLatest, oldestSeq, PAGE, prependOlder, type ViewMessage } from '../utils/model';
import { trimOldest } from '../utils/scroll';
import type { ScrollAnchor } from './useScrollAnchor';

// A burst of chat:changed (a catch-up delivers one per message) reloads the conversation once.
const COALESCE_MS = 50;

export interface ConversationMessages {
  messages: ViewMessage[];
  hasMore: boolean | null;
  loadOlder(): Promise<void>;
}

export function useConversationMessages({
  identity,
  convId,
  cache,
  visible,
  scroll,
  onError,
}: {
  identity: string;
  convId: number;
  cache: ChatCache | null;
  visible: boolean;
  scroll: Pick<ScrollAnchor, 'atBottom' | 'captureAnchor'>;
  onError(message: string): void;
}): ConversationMessages {
  const [messages, setMessages] = useState<ViewMessage[]>([]);
  const [hasMore, setHasMore] = useState<boolean | null>(null);
  const generation = useRef(0);
  const loadingOlder = useRef(false);
  const shown = useRef<ViewMessage[]>([]);
  shown.current = messages;
  const visibleRef = useRef(visible);
  const stale = useRef(false);
  // A page landed that nobody could see (another tab, or a hidden window): it is read once someone can.
  const unread = useRef(false);
  const catchUp = useRef<() => void>(() => undefined);

  useEffect(() => {
    let alive = true;
    stale.current = false;
    unread.current = false;
    const markReadIfSeen = () => {
      if (visibleRef.current && document.visibilityState === 'visible') {
        unread.current = false;
        void desktop.chat.markRead(convId);
      } else unread.current = true;
    };
    // Paint from IndexedDB first; the chat process's answer replaces it a moment later.
    void cache?.recent(identity, convId, PAGE).then((cached) => {
      if (alive && cached.length > 0) setMessages((current) => (current.length === 0 ? cached.map(fromCache) : current));
    });
    const load = async () => {
      const gen = ++generation.current;
      const res = await desktop.chat.messages({ convId, limit: PAGE });
      if (!alive || gen !== generation.current) return;
      if (!res.ok) {
        onError(chatMessageFor(res.error.code));
        return;
      }
      const { messages: merged, gap } = mergeLatest(shown.current, res.data.messages);
      // Only trim while the reader is at the bottom; someone scrolled up is reading those messages.
      const { messages: kept, trimmed } = scroll.atBottom.current ? trimOldest(merged) : { messages: merged, trimmed: false };
      setMessages(kept);
      // A page's hasMore speaks for history below that page. Once older messages are shown beneath it, only
      // "Load older" knows whether more remain below those.
      const pageOnly = oldestSeq(merged) === oldestSeq(res.data.messages);
      if (trimmed || gap) setHasMore(true);
      else setHasMore((more) => (more === null || pageOnly ? more === true || res.data.hasMore : more));
      void cache?.putMessages(identity, res.data.messages);
      if (!visibleRef.current) stale.current = true;
      markReadIfSeen();
    };
    const reload = trailing(() => void load(), COALESCE_MS);
    // The Chat tab stays mounted while another tab shows, and document visibility is per window: reloading,
    // caching and marking read there would be work for nobody and would mark unseen messages read.
    // Showing the tab again catches up once.
    const off = desktop.chat.onChanged((event) => {
      if (event.convId !== convId) return;
      if (visibleRef.current) reload();
      else stale.current = true;
    });
    catchUp.current = () => {
      if (stale.current) {
        stale.current = false;
        void load();
      } else if (unread.current) markReadIfSeen();
    };
    const onVisible = () => {
      if (visibleRef.current && document.visibilityState === 'visible') markReadIfSeen();
    };
    document.addEventListener('visibilitychange', onVisible);
    void load();
    return () => {
      alive = false;
      reload.cancel();
      catchUp.current = () => undefined;
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [identity, convId, cache, scroll, onError]);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible) catchUp.current();
  }, [visible]);

  const loadOlder = useCallback(async () => {
    const before = oldestSeq(shown.current);
    if (before === null || loadingOlder.current) return;
    loadingOlder.current = true;
    const res = await desktop.chat.messages({ convId, beforeSeq: before, limit: PAGE });
    loadingOlder.current = false;
    if (!res.ok) {
      onError(chatMessageFor(res.error.code));
      return;
    }
    scroll.captureAnchor();
    setMessages((current) => prependOlder(current, res.data.messages));
    setHasMore(res.data.hasMore);
  }, [convId, scroll, onError]);

  return { messages, hasMore, loadOlder };
}

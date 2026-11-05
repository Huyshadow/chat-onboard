import { useEffect, useState } from 'react';
import type { ChatCachePort, DesktopChatAccess } from '@renderer/features/chat/application/chat-access';

export function useChatCache(access: Pick<DesktopChatAccess, 'cache'>): ChatCachePort | null {
  const [cache, setCache] = useState<ChatCachePort | null>(null);
  useEffect(() => {
    let alive = true;
    let opened: ChatCachePort | null = null;
    // The cache is an optimisation: if IndexedDB is unavailable the panel still works, just slower.
    access.cache
      .open()
      .then((c) => {
        opened = c;
        if (alive) setCache(c);
        else c.close();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      opened?.close();
    };
  }, [access]);
  return cache;
}

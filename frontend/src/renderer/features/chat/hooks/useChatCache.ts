import { useEffect, useState } from 'react';
import { openChatCache, type ChatCache } from '../cache/cache-db';

export function useChatCache(): ChatCache | null {
  const [cache, setCache] = useState<ChatCache | null>(null);
  useEffect(() => {
    let alive = true;
    let opened: ChatCache | null = null;
    // The cache is an optimisation: if IndexedDB is unavailable the panel still works, just slower.
    openChatCache()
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
  }, []);
  return cache;
}

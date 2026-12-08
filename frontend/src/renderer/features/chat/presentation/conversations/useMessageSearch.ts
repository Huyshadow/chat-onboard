import { useEffect, useState } from 'react';
import type { ChatSearchHit } from '@renderer/features/chat/ports/desktop-chat';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';

/** Message search runs in the chat database; a newer query drops the answer to an older one. */
export function useMessageSearch(access: DesktopRendererAccess, query: string): ChatSearchHit[] | null {
  const [hits, setHits] = useState<ChatSearchHit[] | null>(null);

  useEffect(() => {
    if (query.trim() === '') {
      setHits(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void access.chat.search({ query }).then(
        (res) => {
          if (alive && res.ok) setHits(res.data.hits);
        },
        () => undefined,
      );
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, access]);
  return hits;
}

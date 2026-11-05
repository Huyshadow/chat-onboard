import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { createDraftCoordinator, type DraftCoordinator } from '@renderer/features/chat/application/drafts';

/** React binding for the draft coordinator; the composer text stays React state. */
export function useDraft(cache: Pick<ChatCachePort, 'loadDraft' | 'saveDraft'> | null, identity: string, convId: number): [string, (text: string) => void] {
  const [draft, setDraft] = useState('');
  const latest = useRef('');
  latest.current = draft;
  const coordinator = useRef<DraftCoordinator | null>(null);

  useEffect(() => {
    const current = createDraftCoordinator({
      identity,
      convId,
      store: cache,
      initial: latest.current,
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      publish: setDraft,
    });
    coordinator.current = current;
    void current.load();
    return () => {
      if (coordinator.current === current) coordinator.current = null;
      void current.dispose();
    };
  }, [identity, convId, cache]);

  const edit = useCallback((text: string) => {
    latest.current = text;
    setDraft(text);
    coordinator.current?.edit(text);
  }, []);

  return [draft, edit];
}

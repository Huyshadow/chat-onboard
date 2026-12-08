import { useCallback, useEffect, useRef, useState } from 'react';
import { createDraftCoordinator, type DraftCoordinator, type DraftStore } from '@renderer/features/chat/application/history/drafts';

/** React binding for the draft coordinator; the composer text stays React state. */
export function useDraft(store: DraftStore, convId: number): [string, (text: string) => void] {
  const [draft, setDraft] = useState('');
  const latest = useRef('');
  latest.current = draft;
  const coordinator = useRef<DraftCoordinator | null>(null);

  useEffect(() => {
    const current = createDraftCoordinator({
      convId,
      store,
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
  }, [convId, store]);

  const edit = useCallback((text: string) => {
    latest.current = text;
    setDraft(text);
    coordinator.current?.edit(text);
  }, []);

  return [draft, edit];
}

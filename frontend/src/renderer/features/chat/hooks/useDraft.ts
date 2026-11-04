import { useEffect, useRef, useState } from 'react';
import type { ChatCache } from '../cache/cache-db';

export function useDraft(cache: ChatCache | null, identity: string, convId: number): [string, (text: string) => void] {
  const [draft, setDraft] = useState('');
  const loaded = useRef(false);
  const latest = useRef('');
  latest.current = draft;

  useEffect(() => {
    let alive = true;
    void cache?.loadDraft(identity, convId).then((text) => {
      // A run that was already cleaned up (StrictMode runs effects twice) must not mark the draft loaded:
      // the live run would then skip it and the unmount would save the empty composer over it.
      if (!alive) return;
      // Never overwrite what was typed before the cache answered.
      if (!loaded.current) setDraft((current) => (current === '' ? text : current));
      loaded.current = true;
    });
    return () => {
      alive = false;
      // Leaving the conversation must not drop the last 300 ms of typing.
      if (loaded.current) void cache?.saveDraft(identity, convId, latest.current);
    };
  }, [identity, convId, cache]);

  useEffect(() => {
    if (!loaded.current) return;
    const timer = setTimeout(() => void cache?.saveDraft(identity, convId, draft), 300);
    return () => clearTimeout(timer);
  }, [draft, identity, convId, cache]);

  return [draft, setDraft];
}

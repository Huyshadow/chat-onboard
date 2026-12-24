import { useEffect, useMemo, useRef, useState } from 'react';
import type { DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';

/** How often the answer is refreshed. The registry's TTL is 30 s, so a person who goes away shows as offline within ~30 s plus one poll. */
export const PRESENCE_POLL_MS = 20_000;
/** The account service answers for at most this many people per call. */
export const PRESENCE_CHUNK = 100;

const EMPTY: ReadonlyMap<string, boolean> = new Map();

/** Whether each of `users` is online, from the account service. A user is absent from the map until the first answer, and a
 * failed poll keeps the last one: "unknown" is never shown as "offline". It polls at once, every `pollMs`, when the set of
 * users changes and when chat comes back online, and it pauses while the window is hidden. */
export function usePresence(directory: DirectoryPort, identity: string, users: readonly string[], online: boolean, pollMs = PRESENCE_POLL_MS): ReadonlyMap<string, boolean> {
  const [answer, setAnswer] = useState<ReadonlyMap<string, boolean>>(EMPTY);
  const [epoch, setEpoch] = useState(0);
  // The set, not the array: the same people in another order are not a change. Account names hold no commas.
  const key = useMemo(() => [...new Set(users)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(','), [users]);

  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) setEpoch((n) => n + 1);
    wasOnline.current = online;
  }, [online]);

  // Another account's answers are not this one's.
  useEffect(() => () => setAnswer(EMPTY), [identity]);

  useEffect(() => {
    const list = key === '' ? [] : key.split(',');
    if (list.length === 0) {
      setAnswer((current) => (current.size === 0 ? current : EMPTY));
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      if (document.visibilityState === 'hidden') return;
      const chunks: string[][] = [];
      for (let i = 0; i < list.length; i += PRESENCE_CHUNK) chunks.push(list.slice(i, i + PRESENCE_CHUNK));
      const results = await Promise.all(chunks.map((chunk) => directory.presence({ users: chunk }).catch(() => null)));
      if (!alive) return;
      // One failed chunk keeps the whole last answer: half a picture would show the rest as offline.
      const online = new Set<string>();
      for (const result of results) {
        if (!result?.ok) return;
        for (const user of result.data.online) online.add(user);
      }
      setAnswer(new Map(list.map((user) => [user, online.has(user)] as const)));
    }
    async function tick() {
      await poll();
      if (alive) timer = setTimeout(() => void tick(), pollMs);
    }
    void tick();

    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [directory, key, pollMs, epoch]);

  return answer;
}

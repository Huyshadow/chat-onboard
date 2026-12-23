import { useEffect, useState } from 'react';

/** How long a start with no network waits before the list shows what the device holds. */
export const OFFLINE_SHOW_MS = 2000;

/**
 * The list shows once the first catch-up (getDifference) is done: the state reaches `online`. A start that cannot catch up
 * shows the stored list anyway: `offline` for {@link OFFLINE_SHOW_MS} (no network), or any other state (a failed sync, a
 * full store). Later reconnects never hide the list again.
 */
export function useFirstCatchUp(state: string | undefined): boolean {
  const [done, setDone] = useState(false);
  const waiting = state === undefined || state === 'connecting' || state === 'syncing';
  useEffect(() => {
    if (done || waiting) return;
    if (state !== 'offline') { setDone(true); return; }
    const timer = setTimeout(() => setDone(true), OFFLINE_SHOW_MS);
    return () => clearTimeout(timer);
  }, [done, waiting, state]);
  return done;
}

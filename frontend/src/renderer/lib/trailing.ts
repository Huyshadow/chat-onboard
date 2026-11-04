/**
 * Runs `fn` once, `ms` after the last of a burst of calls, but no later than `maxWait` after the burst's
 * first call: a steady stream (main coalesces changes every 40 ms) would otherwise postpone it forever.
 */
export function trailing(fn: () => void, ms: number, maxWait = 250): { (): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = undefined;
    fn();
  };
  const call = () => {
    clearTimeout(timer);
    timer = setTimeout(fire, ms);
    deadline ??= setTimeout(fire, maxWait);
  };
  call.cancel = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = undefined;
  };
  return call;
}

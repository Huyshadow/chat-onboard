import type { ChatViewReacts } from '@shared/domain/chat-view';

/**
 * Puts a message's drawn reactions (the database set with the Page's overlay) on the message and hands back the same
 * object while they are the same: a memoized row re-renders only when its own reactions change.
 */
export function createReactMerge<M extends { reacts?: ChatViewReacts }>(): (m: M, reacts: ChatViewReacts | undefined) => M {
  const seen = new WeakMap<M, { json: string | null; out: M }>();
  return (m, reacts) => {
    const json = reacts ? JSON.stringify(reacts) : null;
    const held = seen.get(m);
    if (held && held.json === json) return held.out;
    let out: M;
    if (reacts) out = { ...m, reacts };
    else {
      const { reacts: _drop, ...rest } = m;
      out = rest as M;
    }
    seen.set(m, { json, out });
    return out;
  };
}

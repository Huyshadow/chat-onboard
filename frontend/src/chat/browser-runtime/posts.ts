import { reactViewOf, type ReactRecord } from '@shared/domain/chat-domain';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { reactLastOf, unreadOf } from './views';

/** Reads the stored counts again (the apply that changed them is already committed), then posts them if they moved. */
export async function refreshUnread(rt: RuntimeContext, h: Holding) {
  try {
    [h.unread, h.reactLast] = await Promise.all([h.store!.unreadCounts(), h.store!.reactLatest()]);
  } catch (err) {
    rt.log.warn('chat.unread_read_failed', { err });
    return;
  }
  postUnread(rt, h);
}

export function postUnread(rt: RuntimeContext, h: Holding) {
  if (h.closing) return;
  const before = h.unreadPosted;
  const counts = unreadOf(h);
  if (h.unreadPosted !== before) rt.post({ type: 'unread', counts, reactLast: reactLastOf(h) });
}

/** Asks the engine (its first ask per connection fetches them) and posts only what changed. */
export function postReceipts(rt: RuntimeContext, h: Holding) {
  const shown = h.receipts;
  const engine = h.resources?.engine;
  if (!shown || !engine || h.closing) return;
  const receipts = engine.receipts(shown.convId);
  const key = JSON.stringify(receipts);
  if (key === shown.posted) return;
  shown.posted = key;
  rt.post({ type: 'receipts', convId: shown.convId, receipts });
}

/** The stored catalogue goes to the page, in order (each post waits for the one before it). */
export function postReacts(rt: RuntimeContext, h: Holding, rows: ReactRecord[]) {
  h.reactPosts = h.reactPosts.then(() => {
    if (rt.state.holding !== h) return;
    rt.post({ type: 'reacts', items: rows.map(reactViewOf) });
  }).catch((err: unknown) => rt.log.warn('chat.reacts_post_failed', { err }));
}

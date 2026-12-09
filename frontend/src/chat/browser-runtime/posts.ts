import { reactViewOf, type ReactRecord } from '@shared/domain/chat-domain';
import type { RuntimeContext } from './context';
import { reactStillKey, type Holding } from './holding';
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

/**
 * The catalogue goes to the page after the bytes of each still it has not got yet (kept by `saveStill`): the page makes
 * a blob URL of them for the pill. A still the page no longer needs (a replaced react's) is forgotten here too.
 */
export function postReacts(rt: RuntimeContext, h: Holding, rows: ReactRecord[]) {
  h.reactPosts = h.reactPosts.then(async () => {
    if (rt.state.holding !== h) return;
    const items = rows.map(reactViewOf);
    const wanted = new Set(items.flatMap((r) => (r.stillMediaId ? [r.stillMediaId] : [])));
    for (const mediaId of h.stills) if (!wanted.has(mediaId)) h.stills.delete(mediaId);
    const fresh: { mediaId: string; still: Blob }[] = [];
    for (const mediaId of wanted) {
      const still = h.stills.has(mediaId) ? undefined : await h.store?.reactBlob(reactStillKey(mediaId));
      if (still) fresh.push({ mediaId, still });
    }
    if (rt.state.holding !== h) return;
    for (const { mediaId } of fresh) h.stills.add(mediaId);
    if (fresh.length > 0) rt.post({ type: 'reactStills', items: fresh });
    rt.post({ type: 'reacts', items });
  }).catch((err: unknown) => rt.log.warn('chat.reacts_post_failed', { err }));
}

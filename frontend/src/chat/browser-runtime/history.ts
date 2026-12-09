import type { ToWorker } from '@shared/web-worker-protocol';
import { SessionFailure } from '@chat/application/session/session';
import { HISTORY_PAGE } from '@chat/application/sync/history-sync';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { conversationPage, mapSent, refusal, snapshotOf } from './views';

/**
 * G7: the page shows a conversation. When it has no history yet (history_from NULL: a new device, a too_far reload)
 * its newest 50 come from the server; once saved, the page gets that conversation's newest page again, since rows
 * older than what it shows never come as a delta.
 */
export function openHistory(rt: RuntimeContext, h: Holding, convId: number) {
  const application = h.application;
  if (!application || h.closing) return;
  void application.execute({ op: 'history', convId, older: false }).then(
    async (result) => {
      if (!('loaded' in result) || result.loaded === 0 || h.closing || rt.state.holding !== h) return;
      if (!h.convs.has(convId)) h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
      const byConv = { [convId]: await conversationPage(h, convId, h.resources?.engine.outbox.values() ?? []) };
      if (h.closing || rt.state.holding !== h) return;
      rt.post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
    },
    (err: unknown) => rt.log.warn('chat.history_failed', { convId, err }),
  );
}

/**
 * "Load older" (G7), as the desktop's: the stored page before `beforeSeq`; when the store has fewer than a page, the
 * session asks the server for the page before them and the store is read again. `more`: older rows may remain, in the
 * store or on the server (history_from is not 0). A failure is a `reply` with ok false.
 */
export async function olderPage(rt: RuntimeContext, msg: Extract<ToWorker, { type: 'older' }>) {
  const h = rt.state.holding;
  const fail = (error: string) => rt.post({ type: 'reply', id: msg.id, ok: false, error });
  if (!h || !h.store || h.closing) { fail(rt.state.identity ? 'Chat is open in another tab.' : 'Not signed in.'); return; }
  const { convId, beforeSeq } = msg;
  try {
    let page = await h.store.readHistory(convId, { limit: HISTORY_PAGE, beforeSeq });
    let more = page.hasMore;
    if (page.messages.length < HISTORY_PAGE && h.application) {
      // As the desktop: before the oldest row the page shows; the session goes below history_from when that is lower.
      const result = await h.application.execute({ op: 'history', convId, older: true, beforeSeq });
      const server = 'loaded' in result ? result : { loaded: 0, more: true };
      if (server.loaded > 0) page = await h.store.readHistory(convId, { limit: HISTORY_PAGE, beforeSeq });
      more = page.hasMore || server.more;
    }
    if (h.closing || rt.state.holding !== h) return;
    const messages = page.messages.map((m) => mapSent(m, page.reacts?.get(m.serverId)));
    rt.post({ type: 'older', id: msg.id, convId, messages, more });
  } catch (err) {
    rt.log.warn('chat.history_failed', { convId, err });
    fail(err instanceof SessionFailure ? refusal(err) : 'Chat request failed.');
  }
}

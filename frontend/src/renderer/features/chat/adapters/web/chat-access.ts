import type { BrowserChatAccess } from '@renderer/features/chat/application/access/chat-access';
import { createPageReacts, type PageReacts } from '@renderer/features/chat/application/reactions/page-reacts';
import type { WebChatApi } from '@renderer/features/chat/ports/web-chat-api';
import { createPageObserver, withObserverIdentity } from '../page-observer';
import { createPageProbe } from '@renderer/observe/probe';
import type { PageProbe } from '@renderer/features/chat/ports/page-probe';
import { benchReceived } from '@renderer/lib/reaction-anim/bench/bench-api';

/** The page's localStorage, or null when the browser blocks it (pending_reacts then lives in memory). */
function pageStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Composition root for the browser page: the HTTP bridge is the only capability it owns. */
export function createBrowserChatAccess(api: WebChatApi, probe: PageProbe = createPageProbe()): BrowserChatAccess {
  // v1/4: the page owns the reaction lane and pending_reacts (§8.5); the Worker relays its REACT batches and says what came back.
  const observer = createPageObserver(undefined, { probe });
  const reacts: PageReacts = withObserverIdentity(createPageReacts({
    storage: pageStorage(),
    ...(observer.observe && { observe: observer.observe, afterPaint: observer.afterPaint, signalSeen: probe.noteSignalAt }),
    // Fire and forget: the answer (REACT_ACK_BATCH) comes back as a reactEvent; a batch that did not leave is resent by the lane.
    transmit: (convId, ops) => { void api.action({ type: 'reactBatch', convId, ops }).catch(() => undefined); },
    view: (v) => { void api.action({ type: 'reactView', ...v }).catch(() => undefined); },
    // The lane waits for this before it resends; a refused or failed pull is not an error for it.
    pull: () => api.action({ type: 'reactPull' }).then(() => undefined, () => undefined),
    markPlayed: (convId, seq, rev) => { void api.action({ type: 'markReactionPlayed', convId, seq, rev }).catch(() => undefined); },
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
  }), observer);
  api.onReact?.((event) => {
    // The perf bench's ?bench page records what each pull drew, as it reaches the page (bench-api.ts); a no-op otherwise.
    if (event.type === 'reactsPulled') for (const m of event.msgs) benchReceived(event.conv, m.msg, m.rev, m.rows);
    reacts.event(event);
  });
  observer.queues.react = () => reacts.queue();
  return {
    reacts,
    ...(observer.observe && { observer }),
    kind: 'browser',
    snapshot: (convId) => api.snapshot(convId),
    action: (action, convId) => api.action(action, convId),
    loaded: () => api.loaded(),
    ...(api.markRead && { markRead: (convId) => api.markRead!(convId) }),
    ...(api.front && { front: () => api.front!() }),
    ...(api.older && { older: (convId, beforeSeq) => api.older!(convId, beforeSeq) }),
    ...(api.onProgress && { onProgress: (cb) => api.onProgress!(cb) }),
    ...(api.onEngine && { onEngine: (cb) => api.onEngine!(cb) }),
    ...(api.onReact && { onReact: (cb) => api.onReact!(cb) }),
    ...(api.onReactsChanged && { onReactsChanged: (cb) => api.onReactsChanged!(cb) }),
  };
}

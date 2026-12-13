import type { ToWorker } from '@shared/web-worker-protocol';
import { conversationRecordOf } from '@shared/domain/chat-domain';
import { runAction } from './browser-runtime/actions';
import { createRuntimeContext } from './browser-runtime/context';
import type { BrowserRuntimeDeps } from './browser-runtime/deps';
import { olderPage, openHistory } from './browser-runtime/history';
import { acquire } from './browser-runtime/lock';
import { postReceipts } from './browser-runtime/posts';
import { signOut } from './browser-runtime/tenure';

export type { BrowserRuntimeDeps } from './browser-runtime/deps';

/** A chat list row from the account service as the store keeps it (the peer is a display name). */
export interface BrowserRuntime {
  handle(msg: ToWorker): void;
}

/**
 * The page's end of the chat worker. This module only routes the page's messages; each feature lives under
 * browser-runtime/: the tenure (lock, store, teardown), the session wiring, the views and deltas posted to the page,
 * history, and the page's actions.
 */
export function createBrowserRuntime(deps: BrowserRuntimeDeps): BrowserRuntime {
  const rt = createRuntimeContext(deps);
  const { log, state } = rt;
  return {
    handle(msg) {
      switch (msg.type) {
        case 'attach':
          if (state.identity) { log.warn('chat.attach_ignored', {}); return; }
          state.identity = { user: msg.user, server: rt.serverLabel };
          state.observe = msg.observe;
          acquire(rt, false);
          return;
        case 'useHere':
          acquire(rt, true);
          return;
        case 'action':
          void runAction(rt, msg);
          return;
        case 'signOut':
          void signOut(rt, msg.clearLocal);
          return;
        case 'receipts':
          state.shownConv = msg.convId;
          if (!state.holding) return;
          state.holding.receipts = { convId: msg.convId, posted: null };
          postReceipts(rt, state.holding);
          openHistory(rt, state.holding, msg.convId);
          return;
        case 'read':
          state.holding?.resources?.engine.markRead(msg.convId);
          return;
        case 'wantReactPart':
          state.holding?.resources?.reactCatalogue?.want(msg.key, msg.part, msg.missingFile ? { missingFile: true } : undefined);
          return;
        case 'prefetchReactParts':
          state.holding?.resources?.reactCatalogue?.prefetch(msg.keys);
          return;
        case 'front':
          void state.holding?.application?.front();
          return;
        case 'older':
          void olderPage(rt, msg);
          return;
        case 'titles': {
          const store = state.holding?.store;
          if (!store) return;
          const now = rt.now();
          // The names the reactions dialog shows are kept with them, for offline.
          Promise.all([
            store.upsertConversations(msg.items.map((t) => conversationRecordOf(t, now))),
            ...msg.items.filter((t) => t.members.length > 0).map((t) => store.upsertMembers(t.convId, t.members)),
          ]).catch((err: unknown) => log.warn('chat.titles_save_failed', { err }));
          return;
        }
      }
    },
  };
}

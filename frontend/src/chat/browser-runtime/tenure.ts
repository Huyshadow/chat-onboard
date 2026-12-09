import { openIndexedDbStore, type IndexedDbStore } from '../adapters/storage/indexeddb-store';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';

export function openStore(rt: RuntimeContext, h: Holding, dbName: string, deviceId: string): Promise<IndexedDbStore> {
  return openIndexedDbStore({ idb: rt.deps.idb, keyRange: rt.deps.keyRange, dbName, sources: h.sources, log: rt.log, fenced: true, account: { userId: h.user, deviceId } }).then((store) => {
    h.unwatchStore?.();
    h.store = store;
    h.unwatchStore = store.onClosed(() => storeClosed(rt, h, store));
    return store;
  });
}

/** Another connection (a newer version, a delete from another tab) closed our database. */
export function storeClosed(rt: RuntimeContext, h: Holding, store: IndexedDbStore) {
  if (h.closing || h.store !== store) return;
  const application = h.application;
  if (!application) return;
  // Synchronously: the session must stop using the closed database before anything else runs.
  const stopped = application.storeChanged(false);
  void (async () => {
    try {
      await stopped;
      // Reopening is only right while the identity still exists: a sign-out elsewhere deletes the record first.
      const record = await rt.withSessions((sessions) => sessions.peek(h.user, h.server));
      if (h.closing) return;
      if (record) {
        await application.storeChanged(true);
        return;
      }
      await teardown(rt, h, { flush: false });
      h.release();
      rt.state.identity = null;
      rt.status('off');
    } catch (err) {
      rt.fail(err, 'Chat storage is unavailable.');
    }
  })();
}

export async function teardown(rt: RuntimeContext, h: Holding, opts: { flush: boolean }) {
  h.closing = true;
  h.cancelDelta?.();
  h.cancelDelta = null;
  if (rt.state.holding === h) rt.state.holding = null;
  h.unwatchStore?.();
  h.unwatchStore = null;
  // Losing the lock: close the store and drop the socket first, so nothing the stopping session still has queued
  // can reach the database or the server while the new holder runs. `stop()` waits behind any command in flight.
  if (!opts.flush) {
    h.store?.close();
    h.resources?.halt();
  }
  try { await h.application?.stop(); } catch (err) { rt.log.error('chat.runtime_failed', { err }); }
  h.store?.close();
  h.preopened?.close();
}

/** The lock was taken from us: stop without flushing and let the page offer "use here". */
export function lose(rt: RuntimeContext, h: Holding) {
  if (h.closing) return;
  void teardown(rt, h, { flush: false }).then(() => rt.status('elsewhere'));
}

/** `final` is the status the page ends on: `off` for a person's sign-out, `signedOut` when the account service ended the session. */
export async function signOut(rt: RuntimeContext, clearLocal: boolean, final: 'off' | 'signedOut' = 'off') {
  const current = rt.state.identity;
  if (!current) return;
  const h = rt.state.holding;
  try {
    if (h) await teardown(rt, h, { flush: true });
    if (clearLocal) await rt.withSessions((sessions) => sessions.forget(current.user, current.server));
  } catch (err) {
    rt.fail(err, err instanceof Error ? err.message : 'Could not clear local data.');
    h?.release();
    rt.state.identity = null;
    return;
  }
  h?.release();
  rt.state.identity = null;
  rt.status(final);
}

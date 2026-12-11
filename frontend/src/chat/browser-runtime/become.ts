import { conversationTitleOf, reactUploadViewOf } from '@shared/domain/chat-domain';
import { AuthError } from '../adapters/auth/auth-client';
import type { ChatSessionRecord } from '../adapters/storage/chat-session-store';
import { createChatSession } from '@chat/application/session/session';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { postReacts } from './posts';
import { buildSessionResources } from './session-resources';
import { openStore, signOut, teardown } from './tenure';
import { attachPages, snapshotOf } from './views';

export async function become(rt: RuntimeContext, h: Holding) {
  const { user, server } = h;
  let record: ChatSessionRecord;
  try {
    record = await rt.withSessions((sessions) => sessions.resolve(user, server));
    if (h.closing) return;
    const store = await openStore(rt, h, record.dbName, record.deviceId);
    h.preopened = store;
    if (h.closing) return;
    const restored = await store.load();
    for (const convId of restored.convs.keys()) h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
    [h.unread, h.reactLast] = await Promise.all([store.unreadCounts(), store.reactLatest()]);
    // With a bridge-issued id the store's own is not the one HELLO carries, so the page learns it once it is resolved.
    h.device = rt.deps.deviceId ? null : record.deviceId;
    const byConv = await attachPages(h, restored.outbox.values());
    if (h.closing) return;
    rt.post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
    // The chat list as last named by the account service, for when it cannot be reached (offline chat list).
    void store.conversations().then(
      async (rows) => {
        const members = await Promise.all(rows.map((r) => store.members(r.convId)));
        if (rt.state.holding === h && rows.length > 0) rt.post({ type: 'titles', items: rows.map((r, i) => conversationTitleOf(r, members[i])) });
      },
      (err: unknown) => rt.log.warn('chat.titles_read_failed', { err }),
    );
    // My custom react uploads still in flight or rejected (v1/5).
    void store.reactUploads().then(
      (rows) => { if (rt.state.holding === h) rt.post({ type: 'reactUploads', items: rows.map(reactUploadViewOf) }); },
      (err: unknown) => rt.log.warn('chat.react_uploads_read_failed', { err }),
    );
    // The react catalogue kept from the last connect, so the picker lists it before (or without) a new one.
    void store.reacts().then(
      (rows) => {
        if (rows.length > 0) postReacts(rt, h, rows);
      },
      (err: unknown) => rt.log.warn('chat.reacts_read_failed', { err }),
    );
    rt.status('connecting');
    const wiring = buildSessionResources(rt, h, record);
    const application = createChatSession({
      open: Object.assign(async (id: Parameters<typeof wiring>[0], isCurrent: () => boolean) => {
        const resources = await wiring(id, isCurrent);
        h.resources = resources;
        return resources;
      }, { postOffline: wiring.postOffline, postUnavailable: wiring.postUnavailable }),
      schedule: rt.schedule,
      state: (state) => {
        if (h.closing) return;
        if (state === 'offline') wiring.postOffline();
        else wiring.postUnavailable();
      },
      failed: (event, err, attempt) => {
        if (event === 'openFailed') rt.log.error('chat.store_unavailable', { err, attempt });
        else if (event === 'flushFailed') rt.log.warn('chat.flush_failed', err === undefined ? { reason: 'pending writes are not durable' } : { err });
        else rt.log.error('chat.runtime_failed', { err });
      },
    });
    h.application = application;
    await application.storeChanged(true);
    let device = record.deviceId;
    if (rt.deps.deviceId) {
      try {
        device = await rt.deps.deviceId();
      } catch (err) {
        if (h.closing) return;
        if (err instanceof AuthError && err.code === 'session_ended') { void signOut(rt, false, 'signedOut'); return; }
        throw err;
      }
      if (h.closing) return;
      if (device !== h.device) {
        h.device = device;
        // Only the header changed (the session has not started, so the attach pages are still current): repost it
        // without pages instead of reading every conversation again. An empty `byConv` replaces nothing on the page.
        rt.post({ type: 'snapshot', snapshot: snapshotOf(h, {}), byConv: {} });
      }
    }
    await application.start({ user, device, servers: rt.deps.servers });
  } catch (err) {
    if (h.closing) return;
    await teardown(rt, h, { flush: false });
    h.release();
    rt.fail(err, 'Could not open local chat storage.');
  }
}

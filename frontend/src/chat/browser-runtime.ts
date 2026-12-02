import type { Logger } from '../platform/logger';
import { conversationRecordOf, conversationTitleOf, reactUploadViewOf, reactViewOf, type MessageReacts, type ReactRecord, type StoredMessage } from '../shared/domain/chat-domain';
import type { OutboxEntry } from './application/persistence';
import type { ChatViewMessage, ChatViewSnapshot, ReactLast } from '../shared/domain/chat-view';
import { CHAT_PAGE, MAX_REACT_BYTES, MAX_REACT_STILL_BYTES } from '../shared/limits';
import { attachmentKind, MAX_UPLOAD_BYTES, mimeForName } from '../shared/media';
import type { FromWorker, ToWorker } from '../shared/web-worker-protocol';
import { AuthError } from './adapters/auth/auth-client';
import { mediaBaseUrl } from './adapters/media/base-url';
import { createBrowserUploadManager } from './adapters/media/browser-upload-manager';
import { createBrowserMediaClient, type BrowserMediaClientOptions } from './adapters/media/media-api';
import { uploadFile, type MediaApi } from './adapters/media/uploader';
import { createChatClientCore, type ChatAddress } from './adapters/server/client-core';
import type { Connect } from './adapters/server/socket';
import { createBlobSourceRegistry, type BlobSourceRegistry } from './adapters/storage/blob-source-registry';
import { openChatSessionStore, type ChatSessionRecord, type ChatSessionStore } from './adapters/storage/chat-session-store';
import { openIndexedDbStore, type IndexedDbStore } from './adapters/storage/indexeddb-store';
import type { FromChat } from './adapters/port/port-protocol';
import { WEB_SESSION_LIMITS } from './application/web-session';
import { createChatSession, SessionFailure, type ChatSession } from './application/session';
import type { SessionResources } from './application/session-ports';
import { createSessionResources, type AttachmentWiring } from './session-wiring';
import type { ObserveSwitch } from './application/react-observe';
import { createCustomReactClient, createReactsClient } from './adapters/server/reacts-api';
import { createReactPullClient } from './adapters/server/react-pull-api';
import { hashBlob, readBlobChunk } from './adapters/media/blob-chunks';
import { isPngHead, REACT_EXT, REACT_MIME, sniffReact, stillPathOf } from './application/react-uploads';
import { createDifferenceClient } from './adapters/server/difference-api';
import type { DifferencePort } from './application/chat-engine';
import { HISTORY_PAGE } from './application/history-sync';
import { writtenReacts } from './react-written';

export interface BrowserRuntimeDeps {
  post(m: FromWorker): void;
  locks: LockManager;
  idb: IDBFactory;
  keyRange: typeof IDBKeyRange;
  connect: Connect;
  /** The chat servers the bridge relays to, in the order it lists them; the client starts at its device's index and fails over. */
  servers: ChatAddress[];
  /** A fresh access token for HELLO. Rejecting with `AuthError('session_ended')` ends the session. */
  getToken(): Promise<string>;
  /** The device id the tokens are issued to; HELLO must carry the same one. Without it the store's own id is used. */
  deviceId?(): Promise<string>;
  log: Logger;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  newId(): string;
  /** The media client uploads go through; tests hand theirs a fake fetch. */
  createMediaClient?(opts: BrowserMediaClientOptions): MediaApi;
  /** The getDifference client; tests hand theirs. Default: the page origin's /api (see createSessionResources below). */
  createDifference?(who: { user: string; device: string }): DifferencePort;
  /** The fetch of the react catalogue client (its stills too); tests hand theirs. Default: the global one. */
  reactsFetch?: typeof fetch;
}

/** Bursts of `changed` collapse into one read of the store: one delta per interval, not one per message. */
export const DELTA_COALESCE_MS = 20;

/** A chat list row from the account service as the store keeps it (the peer is a display name). */
export interface BrowserRuntime {
  handle(msg: ToWorker): void;
}

/** What the page already has for one conversation, so a delta carries only what changed. */
interface ConvView {
  /** Highest `seq` posted to the page. */
  lastSeq: number;
  /** Outbox entries the page shows as pending or failed, by key, with the state it was told. */
  /** What the page shows for each pending key: its state, plus " unsaved" while only in memory. */
  pending: Map<string, string>;
  /** Keys of own sends the page already shows as sent: a stale outbox entry must not turn them back into pending. */
  sentKeys: Set<string>;
  /**
   * The sent seqs the page has, from its newest page on. A hole filled later (getDifference after a lost push) is
   * below `lastSeq`, so it is found by being missing here, not by being newer.
   */
  seqs: Set<number>;
}

const SENT_KEYS_KEPT = 1_000;
const SEQS_KEPT = 2_000;

/** One tab's tenure as the writer of one identity: from acquiring the Web Lock to losing or releasing it. */
interface Holding {
  readonly user: string;
  readonly server: string;
  readonly release: () => void;
  /** The device id this tab's session says HELLO with; null until it is known. */
  device: string | null;
  /** Set once teardown starts; nothing is posted to the page after that except by teardown itself. */
  closing: boolean;
  /** The Blobs of this tenure's attachments: files the page picked, and every blob a store load restores. */
  readonly sources: BlobSourceRegistry;
  store: IndexedDbStore | null;
  /** The store opened before the session starts, handed to the session's first `openStore`. */
  preopened: IndexedDbStore | null;
  unwatchStore: (() => void) | null;
  resources: SessionResources | null;
  application: ChatSession | null;
  convs: Map<number, ConvView>;
  dirty: Set<number>;
  /** Cancels the pending delta run; null when none is scheduled or one is running. */
  cancelDelta: (() => void) | null;
  deltaRunning: boolean;
  /** What the last status told the page, so a conversation snapshot carries the same state. */
  conn: { state: ChatViewSnapshot['state']; node: string | null };
  /** The conversation the page shows, whose receipts it is posted, and what it was last posted. */
  receipts: { convId: number; posted: string | null } | null;
  /** Messages whose reaction set was just saved (`saved` events), by conversation: the next delta re-reads them (F8's older rows). */
  reactDirty: Map<number, Set<number>>;
  /** The unread counts last posted, as JSON, so only a change is posted again. */
  unreadPosted: string | null;
  /** v1/5 (R8): the stored reaction badge per conversation (my messages with `reactStale = 2`), read with the unread counts. */
  reactUnread: Map<number, number>;
  /** v12: the newest reaction by someone else on a message of mine per conversation, read with the badge (the list's reaction line). */
  reactLast: Map<number, ReactLast>;
  /** G6: the stored unread count per conversation (IndexedDB `convs.unread`), read again after every change. */
  unread: Map<number, number>;
  /** The custom react stills the page has the bytes of (v1/5): a still goes once, before the catalogue row that names it. */
  readonly stills: Set<string>;
  /** The catalogue posts in order: each waits for the bytes of its new stills. */
  reactPosts: Promise<void>;
}

/** Where a downloaded custom react still is kept (IndexedDB `reactUploadBlobs`, next to the upload blobs). */
export const reactStillKey = (mediaId: string): string => `still-${mediaId}`;

const isAbort = (err: unknown) => typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';



/** G11: unsent rows sit below the sent ones, in client_msg_id order (fixed-width decimal ids: a longer one is later). */
const byClientMsgId = (a: OutboxEntry, b: OutboxEntry) =>
  a.clientMsgId.length - b.clientMsgId.length || (a.clientMsgId < b.clientMsgId ? -1 : a.clientMsgId > b.clientMsgId ? 1 : 0);

function mapSent(m: StoredMessage, stored?: MessageReacts): ChatViewMessage {
  const a = m.attachment;
  const rows = stored?.rows ?? [];
  return {
    key: m.clientMsgId ?? `${m.convId}:${m.serverId}`, convId: m.convId, seq: m.serverId, sender: m.sender, body: m.body, ts: m.ts, state: 'sent',
    attachment: a ? { mediaId: a.mediaId, name: a.name, size: a.size, kind: attachmentKind(a.mime) } : null,
    // The stored counts and the set's rev, as the desktop's history page shows them; the Page adds its +1 overlay (§6.5).
    ...(rows.length > 0 && { reacts: { rows, pending: false, failed: false } }),
    ...(stored && stored.reactionRev > 0 && { reactionRev: stored.reactionRev }),
  };
}

function mapPending(e: OutboxEntry, user: string): ChatViewMessage {
  const a = e.attachment;
  return {
    key: e.clientMsgId, convId: e.convId, seq: null, sender: user, body: e.body, ts: e.ts, state: e.state === 'failed' || e.state === 'uploading' ? e.state : 'pending',
    attachment: a ? { mediaId: a.mediaId ?? null, name: a.name, size: a.size, kind: attachmentKind(a.mime) } : null,
  };
}

/** Why a session refused a command, as the page's error code (or the line it shows as is). */
function refusal(err: SessionFailure): string {
  switch (err.reason) {
    case 'mediaUnavailable': return 'E_MEDIA_UNAVAILABLE';
    case 'attachmentUnreadable': return 'E_ATTACHMENT_UNREADABLE';
    case 'notSaved': return 'E_ATTACHMENT_NOT_SAVED';
    default: return 'Chat is not connected.';
  }
}

export function createBrowserRuntime(deps: BrowserRuntimeDeps): BrowserRuntime {
  const { post, locks, idb, log, schedule, now } = deps;
  const makeMedia = deps.createMediaClient ?? createBrowserMediaClient;
  // Names this bridge's chat servers in the lock and the local session store: the same account on another bridge is another session.
  const serverLabel = deps.servers.map((a) => `${a.host}:${a.port}`).join(',');
  let identity: { user: string; server: string } | null = null;
  // Test harness only: the page was opened with ?observe=1, so each session logs its reaction events (set by `attach`).
  let observe: ObserveSwitch | undefined;
  let holding: Holding | null = null;
  // The conversation the page shows, kept across tenures: a session that starts later still posts its receipts.
  let shownConv: number | null = null;
  /** True from the moment a lock request is in flight until it settles into holding or elsewhere. */
  let acquiring = false;

  async function withSessions<T>(work: (sessions: ChatSessionStore) => Promise<T>): Promise<T> {
    const sessions = await openChatSessionStore({ idb, now, newId: deps.newId });
    try { return await work(sessions); } finally { sessions.close(); }
  }

  const status = (state: Extract<FromWorker, { type: 'status' }>['state'], extra: { node?: string | null; message?: string } = {}) => post({ type: 'status', state, ...extra });

  function fail(err: unknown, message: string) {
    log.error('chat.runtime_failed', { err });
    status('error', { message });
  }

  // ---- views of the store -------------------------------------------------------------------------------

  const pendingOf = (h: Holding, convId: number): ChatViewMessage[] =>
    [...(h.resources?.engine.outbox.values() ?? [])].filter((e) => e.convId === convId).sort(byClientMsgId).map((e) => mapPending(e, h.user));

  function conversationList(h: Holding): number[] {
    return [...h.convs.keys()].sort((a, b) => a - b).slice(0, WEB_SESSION_LIMITS.snapshotConversations);
  }

  /** One page of history for a conversation (newest `CHAT_PAGE`) plus its outbox, as the attach snapshot shows it. */
  async function conversationPage(h: Holding, convId: number, outbox: Iterable<OutboxEntry>): Promise<ChatViewMessage[]> {
    const page = await h.store!.readHistory(convId, { limit: CHAT_PAGE });
    const view = h.convs.get(convId)!;
    view.lastSeq = page.messages.at(-1)?.serverId ?? 0;
    view.pending.clear();
    const sent = page.messages.map((m) => mapSent(m, page.reacts?.get(m.serverId)));
    view.sentKeys = new Set(sent.filter((m) => !m.key.includes(':')).map((m) => m.key));
    view.seqs = new Set(page.messages.map((m) => m.serverId));
    const pending = [...outbox].filter((e) => e.convId === convId && !view.sentKeys.has(e.clientMsgId)).sort(byClientMsgId).map((e) => mapPending(e, h.user));
    for (const m of pending) view.pending.set(m.key, m.state);
    return [...sent, ...pending];
  }

  /** The newest page of every listed conversation, as the attach snapshot shows them. */
  async function attachPages(h: Holding, outbox: Iterable<OutboxEntry>): Promise<Record<string, ChatViewMessage[]>> {
    const entries = [...outbox];
    const byConv: Record<string, ChatViewMessage[]> = {};
    for (const convId of conversationList(h)) byConv[convId] = await conversationPage(h, convId, entries);
    return byConv;
  }

  function snapshotOf(h: Holding, byConv: Record<string, ChatViewMessage[]>): ChatViewSnapshot {
    const all = Object.values(byConv).flat();
    const pending = all.filter((m) => m.state !== 'sent');
    const sent = all.filter((m) => m.state === 'sent');
    return {
      state: h.conn.state,
      user: h.user,
      server: h.server,
      node: h.conn.node,
      device: h.device,
      conversations: conversationList(h),
      messages: [...sent.slice(-(WEB_SESSION_LIMITS.snapshotMessages - pending.length)), ...pending],
      unread: unreadOf(h),
      reactUnread: reactUnreadOf(h),
      reactLast: reactLastOf(h),
    };
  }

  /** Unread by conversation as the store keeps it (G6: the others' messages above my read id), only those above zero. */
  function unreadOf(h: Holding): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const convId of conversationList(h)) {
      const n = h.unread.get(convId) ?? 0;
      if (n > 0) counts[convId] = n;
    }
    h.unreadPosted = JSON.stringify([counts, reactUnreadOf(h), reactLastOf(h)]);
    return counts;
  }

  /** v1/5 (R8): the reaction badge per conversation, only those above zero. */
  function reactUnreadOf(h: Holding): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const convId of conversationList(h)) {
      const n = h.reactUnread.get(convId) ?? 0;
      if (n > 0) counts[convId] = n;
    }
    return counts;
  }

  /** v12: the newest reaction by someone else on my messages, per conversation. */
  function reactLastOf(h: Holding): Record<string, ReactLast> {
    const last: Record<string, ReactLast> = {};
    for (const convId of conversationList(h)) {
      const r = h.reactLast.get(convId);
      if (r) last[convId] = r;
    }
    return last;
  }

  /** Reads the stored counts again (the apply that changed them is already committed), then posts them if they moved. */
  async function refreshUnread(h: Holding) {
    try {
      [h.unread, h.reactUnread, h.reactLast] = await Promise.all([h.store!.unreadCounts(), h.store!.reactUnreadCounts(), h.store!.reactLatest()]);
    } catch (err) {
      log.warn('chat.unread_read_failed', { err });
      return;
    }
    postUnread(h);
  }

  function postUnread(h: Holding) {
    if (h.closing) return;
    const before = h.unreadPosted;
    const counts = unreadOf(h);
    if (h.unreadPosted !== before) post({ type: 'unread', counts, reactCounts: reactUnreadOf(h), reactLast: reactLastOf(h) });
  }

  /**
   * Messages and outbox changes the page does not have yet for one conversation, or null when it must be re-snapshotted.
   * A reaction changes an older message without a new `seq`: the messages whose set was just saved (`reactDirty`) are
   * read again, so the page gets their rows and rev.
   */
  async function conversationDelta(h: Holding, convId: number): Promise<{ upsert: ChatViewMessage[]; remove: string[] } | null> {
    const view = h.convs.get(convId)!;
    const fresh: StoredMessage[] = [];
    const stored = new Map<number, MessageReacts>();
    const dirty = h.reactDirty.get(convId) ?? new Set<number>();
    h.reactDirty.delete(convId);
    let beforeSeq: number | undefined;
    // Within the range the page shows (its oldest known seq up), a stored row it lacks is a filled hole.
    let floor = Number.POSITIVE_INFINITY;
    for (const seq of view.seqs) floor = Math.min(floor, seq);
    const owed = (seq: number) => seq > view.lastSeq || (seq > floor && !view.seqs.has(seq));
    for (;;) {
      const page = await h.store!.readHistory(convId, { limit: CHAT_PAGE, ...(beforeSeq !== undefined && { beforeSeq }) });
      for (const [seq, r] of page.reacts ?? []) if (owed(seq)) stored.set(seq, r);
      fresh.unshift(...page.messages.filter((m) => owed(m.serverId)));
      if (fresh.length > WEB_SESSION_LIMITS.snapshotMessages) return null;
      const oldest = page.messages[0];
      if (!oldest || oldest.serverId <= Math.min(view.lastSeq, floor) || !page.hasMore) break;
      beforeSeq = oldest.serverId;
    }
    const upsert = fresh.map((m) => mapSent(m, stored.get(m.serverId)));
    // Rows the page already shows whose reactions changed: read each (the newest row at or below its seq is it).
    const refreshed = new Set(fresh.map((m) => m.serverId));
    const reactionDeltas = await Promise.all([...dirty].filter((seq) => !refreshed.has(seq) && view.seqs.has(seq)).map(async (seq) => {
      const one = await h.store!.readHistory(convId, { limit: 1, beforeSeq: seq + 1 });
      const m = one.messages.find((x) => x.serverId === seq);
      return m ? mapSent(m, one.reacts?.get(seq)) : null;
    }));
    for (const message of reactionDeltas) if (message) upsert.push(message);
    for (const m of upsert) if (m.seq !== null && !m.key.includes(':')) view.sentKeys.add(m.key);
    for (const m of upsert) if (m.seq !== null) view.seqs.add(m.seq);
    // Bounded: forgetting the oldest only raises the floor below which holes are not looked for.
    if (view.seqs.size > SEQS_KEPT) view.seqs = new Set([...view.seqs].sort((x, y) => x - y).slice(-SEQS_KEPT));
    if (view.sentKeys.size > SENT_KEYS_KEPT) for (const key of [...view.sentKeys].slice(0, view.sentKeys.size - SENT_KEYS_KEPT)) view.sentKeys.delete(key);
    const outbox = pendingOf(h, convId).filter((m) => !view.sentKeys.has(m.key));
    const remove: string[] = [];
    for (const m of outbox) {
      const shown = m.state;
      if (view.pending.get(m.key) === shown) continue;
      view.pending.set(m.key, shown);
      upsert.push(m);
    }
    const present = new Set(outbox.map((m) => m.key));
    for (const key of [...view.pending.keys()]) {
      if (present.has(key)) continue;
      view.pending.delete(key);
      // Acked: the sent message in this delta already replaces it under the same key.
      if (!view.sentKeys.has(key)) remove.push(key);
    }
    if (fresh.length > 0) view.lastSeq = Math.max(view.lastSeq, fresh[fresh.length - 1]!.serverId);
    return { upsert, remove };
  }

  async function runDeltas(h: Holding) {
    h.cancelDelta = null;
    h.deltaRunning = true;
    try {
      const convIds = [...h.dirty].sort((a, b) => a - b);
      h.dirty.clear();
      const upsert: ChatViewMessage[] = [];
      const remove: string[] = [];
      let listChanged = false;
      for (const convId of convIds) {
        if (!h.convs.has(convId)) {
          h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
          listChanged = true;
        }
        const delta = await conversationDelta(h, convId);
        if (h.closing) return;
        if (delta) {
          upsert.push(...delta.upsert);
          remove.push(...delta.remove);
          continue;
        }
        // Too much for one delta: the page gets this conversation's newest page instead.
        const byConv = { [convId]: await conversationPage(h, convId, h.resources?.engine.outbox.values() ?? []) };
        if (h.closing) return;
        post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
      }
      if (upsert.length > 0 || remove.length > 0 || listChanged) {
        post({ type: 'delta', upsert, remove, ...(listChanged && { conversations: conversationList(h) }) });
      }
      // A conversation new to the list only joins it here, after `changed` has counted without it.
      if (listChanged) postUnread(h);
    } catch (err) {
      log.error('chat.delta_failed', { err });
    } finally {
      h.deltaRunning = false;
      if (h.dirty.size > 0 && !h.closing) planDelta(h);
    }
  }

  function planDelta(h: Holding) {
    if (h.cancelDelta || h.deltaRunning) return;
    h.cancelDelta = schedule(() => { void runDeltas(h); }, DELTA_COALESCE_MS);
  }

  function changed(h: Holding, convId: number) {
    h.dirty.add(convId);
    planDelta(h);
    if (h.receipts?.convId === convId) postReceipts(h);
    void refreshUnread(h);
  }

  /**
   * G7: the page shows a conversation. When it has no history yet (history_from NULL: a new device, a too_far reload)
   * its newest 50 come from the server; once saved, the page gets that conversation's newest page again, since rows
   * older than what it shows never come as a delta.
   */
  function openHistory(h: Holding, convId: number) {
    const application = h.application;
    if (!application || h.closing) return;
    void application.execute({ op: 'history', convId, older: false }).then(
      async (result) => {
        if (!('loaded' in result) || result.loaded === 0 || h.closing || holding !== h) return;
        if (!h.convs.has(convId)) h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
        const byConv = { [convId]: await conversationPage(h, convId, h.resources?.engine.outbox.values() ?? []) };
        if (h.closing || holding !== h) return;
        post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
      },
      (err: unknown) => log.warn('chat.history_failed', { convId, err }),
    );
  }

  /**
   * "Load older" (G7), as the desktop's: the stored page before `beforeSeq`; when the store has fewer than a page, the
   * session asks the server for the page before them and the store is read again. `more`: older rows may remain, in the
   * store or on the server (history_from is not 0). A failure is a `reply` with ok false.
   */
  async function olderPage(msg: Extract<ToWorker, { type: 'older' }>) {
    const h = holding;
    const fail = (error: string) => post({ type: 'reply', id: msg.id, ok: false, error });
    if (!h || !h.store || h.closing) { fail(identity ? 'Chat is open in another tab.' : 'Not signed in.'); return; }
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
      if (h.closing || holding !== h) return;
      const messages = page.messages.map((m) => mapSent(m, page.reacts?.get(m.serverId)));
      post({ type: 'older', id: msg.id, convId, messages, more });
    } catch (err) {
      log.warn('chat.history_failed', { convId, err });
      fail(err instanceof SessionFailure ? refusal(err) : 'Chat request failed.');
    }
  }

  /** Asks the engine (its first ask per connection fetches them) and posts only what changed. */
  function postReceipts(h: Holding) {
    const shown = h.receipts;
    const engine = h.resources?.engine;
    if (!shown || !engine || h.closing) return;
    const receipts = engine.receipts(shown.convId);
    const key = JSON.stringify(receipts);
    if (key === shown.posted) return;
    shown.posted = key;
    post({ type: 'receipts', convId: shown.convId, receipts });
  }

  // ---- the writer's tenure ------------------------------------------------------------------------------

  function openStore(h: Holding, dbName: string, deviceId: string): Promise<IndexedDbStore> {
    return openIndexedDbStore({ idb, keyRange: deps.keyRange, dbName, sources: h.sources, log, fenced: true, account: { userId: h.user, deviceId } }).then((store) => {
      h.unwatchStore?.();
      h.store = store;
      h.unwatchStore = store.onClosed(() => storeClosed(h, store));
      return store;
    });
  }

  /** Another connection (a newer version, a delete from another tab) closed our database. */
  function storeClosed(h: Holding, store: IndexedDbStore) {
    if (h.closing || h.store !== store) return;
    const application = h.application;
    if (!application) return;
    // Synchronously: the session must stop using the closed database before anything else runs.
    const stopped = application.storeChanged(false);
    void (async () => {
      try {
        await stopped;
        // Reopening is only right while the identity still exists: a sign-out elsewhere deletes the record first.
        const record = await withSessions((sessions) => sessions.peek(h.user, h.server));
        if (h.closing) return;
        if (record) {
          await application.storeChanged(true);
          return;
        }
        await teardown(h, { flush: false });
        h.release();
        identity = null;
        status('off');
      } catch (err) {
        fail(err, 'Chat storage is unavailable.');
      }
    })();
  }

  function onChat(h: Holding, message: FromChat) {
    if (h.closing) return;
    if (message.type === 'changed') {
      changed(h, message.convId);
    } else if (message.type === 'engineReady') {
      post({ type: 'engineReady', last: message.last, serverOffset: message.serverOffset, unsent: message.unsent });
    } else if (message.type === 'sendState') {
      post({ type: 'sendState', convId: message.convId, pending: message.pending, sendState: message.sendState, ...(message.retryAfterMs !== undefined && { retryAfterMs: message.retryAfterMs }) });
    } else if (message.type === 'uploadProgress') {
      post({ type: 'progress', clientMsgId: message.clientMsgId, done: message.done, total: message.total });
    } else if (message.type === 'reactEvent') {
      // v1/4: the Page's lane hears it. Newer reactions in the store (a pull's, or my own REACT's ACK: the source does not matter)
      // mark their messages for the delta that follows the engine's `changed`: they are older than the page's head.
      for (const w of writtenReacts(message.event)) {
        const set = h.reactDirty.get(w.conv) ?? new Set<number>();
        set.add(w.serverId);
        h.reactDirty.set(w.conv, set);
      }
      post({ type: 'reactEvent', event: message.event });
    } else if (message.type === 'status') {
      if (message.state === 'unavailable') status('error', { message: 'Chat storage is unavailable.' });
      // G10: rows already saved stay on screen; nothing new can be saved.
      else if (message.state === 'storage_full') status('error', { message: 'Storage full. New messages cannot be saved on this device.' });
      else if (message.state === 'sync_failed') status('error', { message: 'Chat could not catch up with the server. Sign out and in again.' });
      else {
        h.conn = { state: message.state, node: message.node };
        status(message.state, { node: message.node });
        // Shown before the session was online: nothing has asked for its receipts yet.
        if (message.state === 'online') postReceipts(h);
      }
    }
  }

  async function teardown(h: Holding, opts: { flush: boolean }) {
    h.closing = true;
    h.cancelDelta?.();
    h.cancelDelta = null;
    if (holding === h) holding = null;
    h.unwatchStore?.();
    h.unwatchStore = null;
    // Losing the lock: close the store and drop the socket first, so nothing the stopping session still has queued
    // can reach the database or the server while the new holder runs. `stop()` waits behind any command in flight.
    if (!opts.flush) {
      h.store?.close();
      h.resources?.halt();
    }
    try { await h.application?.stop(); } catch (err) { log.error('chat.runtime_failed', { err }); }
    h.store?.close();
    h.preopened?.close();
  }

  /** The lock was taken from us: stop without flushing and let the page offer "use here". */
  function lose(h: Holding) {
    if (h.closing) return;
    void teardown(h, { flush: false }).then(() => status('elsewhere'));
  }

  /**
   * The catalogue goes to the page after the bytes of each still it has not got yet (kept by `saveStill`): the page makes
   * a blob URL of them for the pill. A still the page no longer needs (a replaced react's) is forgotten here too.
   */
  function postReacts(h: Holding, rows: ReactRecord[]) {
    h.reactPosts = h.reactPosts.then(async () => {
      if (holding !== h) return;
      const items = rows.map(reactViewOf);
      const wanted = new Set(items.flatMap((r) => (r.stillMediaId ? [r.stillMediaId] : [])));
      for (const mediaId of h.stills) if (!wanted.has(mediaId)) h.stills.delete(mediaId);
      const fresh: { mediaId: string; still: Blob }[] = [];
      for (const mediaId of wanted) {
        const still = h.stills.has(mediaId) ? undefined : await h.store?.reactBlob(reactStillKey(mediaId));
        if (still) fresh.push({ mediaId, still });
      }
      if (holding !== h) return;
      for (const { mediaId } of fresh) h.stills.add(mediaId);
      if (fresh.length > 0) post({ type: 'reactStills', items: fresh });
      post({ type: 'reacts', items });
    }).catch((err: unknown) => log.warn('chat.reacts_post_failed', { err }));
  }

  async function become(h: Holding) {
    const { user, server } = h;
    let record: ChatSessionRecord;
    try {
      record = await withSessions((sessions) => sessions.resolve(user, server));
      if (h.closing) return;
      const store = await openStore(h, record.dbName, record.deviceId);
      h.preopened = store;
      if (h.closing) return;
      const restored = await store.load();
      for (const convId of restored.convs.keys()) h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
      [h.unread, h.reactUnread, h.reactLast] = await Promise.all([store.unreadCounts(), store.reactUnreadCounts(), store.reactLatest()]);
      // With a bridge-issued id the store's own is not the one HELLO carries, so the page learns it once it is resolved.
      h.device = deps.deviceId ? null : record.deviceId;
      const byConv = await attachPages(h, restored.outbox.values());
      if (h.closing) return;
      post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
      // The chat list as last named by the account service, for when it cannot be reached (offline chat list).
      void store.conversations().then(
        (rows) => {
          if (holding === h && rows.length > 0) post({ type: 'titles', items: rows.map(conversationTitleOf) });
        },
        (err: unknown) => log.warn('chat.titles_read_failed', { err }),
      );
      // My custom react uploads still in flight or rejected (v1/5).
      void store.reactUploads().then(
        (rows) => { if (holding === h) post({ type: 'reactUploads', items: rows.map(reactUploadViewOf) }); },
        (err: unknown) => log.warn('chat.react_uploads_read_failed', { err }),
      );
      // The react catalogue kept from the last connect, so the picker lists it before (or without) a new one.
      void store.reacts().then(
        (rows) => {
          if (rows.length > 0) postReacts(h, rows);
        },
        (err: unknown) => log.warn('chat.reacts_read_failed', { err }),
      );
      status('connecting');
      // A downloaded still is kept by its media id: the pill draws a blob URL made from it, so it is fetched once per rev.
      const keepStill = async (mediaId: string, bytes: Uint8Array) => {
        if (!h.store) throw new Error('react still: no store');
        await h.store.putReactBlob(reactStillKey(mediaId), new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      };
      const attachments: AttachmentWiring<BlobSourceRegistry> = {
        sources: () => h.sources,
        inspect: (sources, isCurrent) => async (file) => {
          const blob = sources.resolve(file.source);
          return blob?.size === file.size && isCurrent() ? { ...file } : null;
        },
        createUploads: ({ sources, user: _user, device: _device, ...session }) =>
          createBrowserUploadManager({ ...session, resolveBlob: (source) => sources.resolve(source), makeMedia, upload: uploadFile }),
        // The page's own origin forwards /api/media to the media service the chat server named; relative, so it
        // resolves against the Worker's origin.
        mediaBase: (raw) => (mediaBaseUrl(raw) !== null ? '/api' : null),
      };
      const wiring = createSessionResources({
        ...(observe && { observe }),
        openStore: async () => {
          if (h.preopened) {
            const first = h.preopened;
            h.preopened = null;
            return first;
          }
          return openStore(h, record.dbName, record.deviceId);
        },
        connect: deps.connect,
        // Cap the browser's jittered redial so short outages leave time for catch-up.
        createClient: (opts) => createChatClientCore({ ...opts, reconnectCapMs: 3_000 }),
        getToken: deps.getToken,
        // The Worker can only reach its own origin (CSP connect-src 'self'), so getDifference goes through the web
        // server's /api/difference, the same cookie path as /api/media: the server names the session from the refresh
        // cookie and calls the core with that session's Bearer token. No token is handled here.
        createDifference: (_raw, who) => (deps.createDifference ?? ((w) => createDifferenceClient({ base: '/api', ...w })))(who),
        // The react catalogue goes the same way: /api/reacts on the page's own origin, the web server holds the token.
        createReacts: (_raw, who) => createReactsClient({ base: '/api', ...who, saveStill: keepStill, ...(deps.reactsFetch && { fetch: deps.reactsFetch }) }),
        createCustomReacts: (_raw, who) => createCustomReactClient({ base: '/api', ...who }),
        createReactPull: (_raw, who) => createReactPullClient({ base: '/api', ...who, ...(deps.reactsFetch && { fetch: deps.reactsFetch }) }),
        // Custom react files are kept in IndexedDB until ready (Ruling R5: file_path = the blob key).
        reactFiles: {
          saveStill: (_identity, mediaId, bytes) => keepStill(mediaId, bytes),
          upload: async (row, base, _identity, signal) => {
            const blobs = h.store;
            if (!blobs || row.filePath === null) throw new Error('react upload: no kept file');
            const send = async (blob: Blob, sha256: string, name: 'react' | 'still') => {
              const kind = name === 'react' ? sniffReact(new Uint8Array(await blob.slice(0, 16).arrayBuffer())) : null;
              const { mediaId } = await uploadFile({
                file: { size: blob.size, sha256, mime: kind ? REACT_MIME[kind] : 'image/png', name: `${name}.${kind ? REACT_EXT[kind] : 'png'}`, purpose: 'react' },
                api: makeMedia({ base, signal }), read: (range) => readBlobChunk(blob, range), signal,
              });
              return mediaId;
            };
            const file = await blobs.reactBlob(row.filePath);
            if (!file) throw new Error('react upload: kept file is gone');
            const mediaId = await send(file, row.sha256, 'react');
            const still = await blobs.reactBlob(stillPathOf(row.filePath));
            const stillMediaId = still ? await send(still, await hashBlob(still), 'still') : undefined;
            signal.throwIfAborted();
            return { mediaId, ...(stillMediaId && { stillMediaId }) };
          },
          discard: async (row) => {
            if (row.filePath !== null) await h.store?.deleteReactBlobs([row.filePath, stillPathOf(row.filePath)]);
          },
        },
        reactUploadsChanged: (rows) => {
          if (holding === h) post({ type: 'reactUploads', items: rows.map(reactUploadViewOf) });
        },
        onSignedOut: () => { void signOut(false, 'signedOut'); },
        attachments,
        log,
        post: (message) => onChat(h, message),
        reactsChanged: (rows) => postReacts(h, rows),
        schedule,
        now,
      });
      const application = createChatSession({
        open: Object.assign(async (id: Parameters<typeof wiring>[0], isCurrent: () => boolean) => {
          const resources = await wiring(id, isCurrent);
          h.resources = resources;
          return resources;
        }, { postOffline: wiring.postOffline, postUnavailable: wiring.postUnavailable }),
        schedule,
        state: (state) => {
          if (h.closing) return;
          if (state === 'offline') wiring.postOffline();
          else wiring.postUnavailable();
        },
        failed: (event, err, attempt) => {
          if (event === 'openFailed') log.error('chat.store_unavailable', { err, attempt });
          else if (event === 'flushFailed') log.warn('chat.flush_failed', err === undefined ? { reason: 'pending writes are not durable' } : { err });
          else log.error('chat.runtime_failed', { err });
        },
      });
      h.application = application;
      await application.storeChanged(true);
      let device = record.deviceId;
      if (deps.deviceId) {
        try {
          device = await deps.deviceId();
        } catch (err) {
          if (h.closing) return;
          if (err instanceof AuthError && err.code === 'session_ended') { void signOut(false, 'signedOut'); return; }
          throw err;
        }
        if (h.closing) return;
        if (device !== h.device) {
          h.device = device;
          // Only the header changed (the session has not started, so the attach pages are still current): repost it
          // without pages instead of reading every conversation again. An empty `byConv` replaces nothing on the page.
          post({ type: 'snapshot', snapshot: snapshotOf(h, {}), byConv: {} });
        }
      }
      await application.start({ user, device, servers: deps.servers });
    } catch (err) {
      if (h.closing) return;
      await teardown(h, { flush: false });
      h.release();
      fail(err, 'Could not open local chat storage.');
    }
  }

  function acquire(steal: boolean) {
    if (!identity || holding || acquiring) return;
    const { user, server } = identity;
    acquiring = true;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const h: Holding = {
      user, server, release: () => release(), device: null, closing: false, sources: createBlobSourceRegistry(), store: null, preopened: null, unwatchStore: null,
      resources: null, application: null, convs: new Map(), dirty: new Set(), cancelDelta: null, deltaRunning: false, reactDirty: new Map(), reactUnread: new Map(), reactLast: new Map(), unreadPosted: null, unread: new Map(), conn: { state: 'connecting', node: null },
      stills: new Set(), reactPosts: Promise.resolve(),
      receipts: shownConv === null ? null : { convId: shownConv, posted: null },
    };
    const request = locks.request(`chat:${user}@${server}`, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
      acquiring = false;
      if (!lock) {
        status('elsewhere');
        return undefined;
      }
      holding = h;
      void become(h);
      return held;
    });
    request.catch((err: unknown) => {
      acquiring = false;
      if (isAbort(err)) lose(h);
      else fail(err, 'Could not acquire the chat lock.');
    });
  }

  // ---- messages from the page ---------------------------------------------------------------------------

  async function runAction(msg: Extract<ToWorker, { type: 'action' }>) {
    const reply = (ok: boolean, error?: string) => post({ type: 'reply', id: msg.id, ok, ...(error !== undefined && { error }) });
    const h = holding;
    const application = h?.application;
    if (!h || !application) {
      reply(false, identity ? 'Chat is open in another tab.' : 'Not signed in.');
      return;
    }
    const { action } = msg;
    try {
      if (action.type === 'send') {
        const body = action.body.trim();
        if (!body) { reply(false, 'Message is empty.'); return; }
        await application.execute({ op: 'send', convId: action.convId, body, clientMsgId: action.clientMsgId, ts: action.ts, ...(action.held && { held: true }) });
        reply(true);
      } else if (action.type === 'sendFile') {
        // The page refuses these first; this is the second line.
        const { file } = action;
        if (file.size === 0) { reply(false, 'E_ATTACHMENT_UNREADABLE'); return; }
        if (file.size > MAX_UPLOAD_BYTES) { reply(false, 'E_ATTACHMENT_TOO_LARGE'); return; }
        const source = h.sources.register(file);
        await application.execute({
          op: 'attach', convId: action.convId, body: action.body.trim(), clientMsgId: action.clientMsgId, ts: action.ts,
          file: { source, name: file.name, size: file.size, mime: mimeForName(file.name) },
        });
        reply(true);
      } else if (action.type === 'reactBatch') {
        // Relayed as it is. A batch the socket could not take is not an error: the Page's lane resends the same ids.
        await application.execute({ op: 'reactBatch', convId: action.convId, ops: action.ops });
        reply(true);
      } else if (action.type === 'reactView') {
        await application.execute({ op: 'reactView', active: action.active, open: action.open, visible: action.visible });
        reply(true);
      } else if (action.type === 'reactPull') {
        await application.execute({ op: 'reactPull' });
        reply(true);
      } else if (action.type === 'markReactionPlayed') {
        const result = await application.execute({ op: 'markReactionPlayed', convId: action.convId, seq: action.seq, rev: action.rev });
        if ('played' in result && result.played) reply(true);
        else reply(false, 'Reactions are not available.');
      } else if (action.type === 'reactUpload') {
        const lane = h.resources?.reactUploads;
        const blobs = h.store;
        if (!lane || !blobs) { reply(false, 'Custom reacts are not available.'); return; }
        const { file, name, still, replacesKey } = action;
        let head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
        const kind = sniffReact(head);
        if (kind !== null && (!still || still.size > MAX_REACT_STILL_BYTES ||
          !isPngHead(new Uint8Array(await still.slice(0, 16).arrayBuffer())))) {
          head = new Uint8Array(0);
        }
        const metadata = { name, size: file.size, head, ...(replacesKey && { replacesKey }) };
        if (file.size > MAX_REACT_BYTES || sniffReact(head) === null) {
          await lane.add({ ...metadata, filePath: null, sha256: await hashBlob(new Blob()) });
        } else {
          const key = `react-${crypto.randomUUID()}`;
          const sha256 = await hashBlob(file);
          try {
            await blobs.putReactBlob(key, file);
            if (still) await blobs.putReactBlob(stillPathOf(key), still);
            await lane.add({ ...metadata, filePath: key, sha256 });
          } catch (err) {
            await blobs.deleteReactBlobs([key, stillPathOf(key)]).catch(() => undefined);
            throw err;
          }
        }
        reply(true);
      } else if (action.type === 'reactDismiss') {
        await h.resources?.reactUploads?.dismiss(action.uploadId);
        reply(true);
      } else if (action.type === 'reactDelete') {
        const lane = h.resources?.reactUploads;
        if (!lane) { reply(false, 'Custom reacts are not available.'); return; }
        await lane.deleteReact(action.reactKey);
        await h.resources?.reactCatalogue?.sync().catch(() => undefined);
        reply(true);
      } else if (action.type === 'retry') {
        const result = await application.execute({ op: 'retry', clientMsgId: action.clientMsgId });
        if ('retried' in result && result.retried) reply(true);
        else reply(false, 'Nothing to retry.');
      } else if (action.type === 'discard') {
        const result = await application.execute({ op: 'discard', clientMsgId: action.clientMsgId });
        if ('discarded' in result && result.discarded) reply(true);
        else reply(false, 'Nothing to discard.');
      } else {
        reply(false, 'Use attach and signOut instead.');
      }
    } catch (err) {
      if (err instanceof SessionFailure) reply(false, refusal(err));
      else { log.error('chat.request_failed', { err }); reply(false, 'Chat request failed.'); }
    }
  }

  /** `final` is the status the page ends on: `off` for a person's sign-out, `signedOut` when the account service ended the session. */
  async function signOut(clearLocal: boolean, final: 'off' | 'signedOut' = 'off') {
    const current = identity;
    if (!current) return;
    const h = holding;
    try {
      if (h) await teardown(h, { flush: true });
      if (clearLocal) await withSessions((sessions) => sessions.forget(current.user, current.server));
    } catch (err) {
      fail(err, err instanceof Error ? err.message : 'Could not clear local data.');
      h?.release();
      identity = null;
      return;
    }
    h?.release();
    identity = null;
    status(final);
  }

  return {
    handle(msg) {
      switch (msg.type) {
        case 'attach':
          if (identity) { log.warn('chat.attach_ignored', {}); return; }
          identity = { user: msg.user, server: serverLabel };
          observe = msg.observe;
          acquire(false);
          return;
        case 'useHere':
          acquire(true);
          return;
        case 'action':
          void runAction(msg);
          return;
        case 'signOut':
          void signOut(msg.clearLocal);
          return;
        case 'receipts':
          shownConv = msg.convId;
          if (!holding) return;
          holding.receipts = { convId: msg.convId, posted: null };
          postReceipts(holding);
          openHistory(holding, msg.convId);
          return;
        case 'read':
          holding?.resources?.engine.markRead(msg.convId);
          return;
        case 'front':
          void holding?.application?.front();
          return;
        case 'older':
          void olderPage(msg);
          return;
        case 'titles': {
          const store = holding?.store;
          if (!store) return;
          const now = deps.now();
          store.upsertConversations(msg.items.map((t) => conversationRecordOf(t, now))).catch((err: unknown) => log.warn('chat.titles_save_failed', { err }));
          return;
        }
      }
    },
  };
}

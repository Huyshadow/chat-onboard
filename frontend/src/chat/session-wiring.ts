import type { Logger } from '../platform/logger';
import { createChatClientCore, type ChatClient, type ClientOptions, type ConnState } from './adapters/server/client-core';
import type { Connect } from './adapters/server/socket';
import { createEngine, type Engine } from './adapters/server/engine';
import type { AppliedReact, ReactEvent, ReactRecord, ReactView } from '../shared/domain/chat-domain';
import { reactViewRows, storedRowsOf } from '../shared/domain/react-state';
import { wireReactCatalogue, type ReactCatalogueWiring } from './react-catalogue';
import type { FromChat } from './adapters/port/port-protocol';
import { SessionFailure, SessionOpenUnavailable } from './application/session';
import type { SelectedReact, SessionIdentity, SessionResources } from './application/session-ports';
import { MAX_DAL_UNSENT } from '../shared/limits';
import { byClientMsgId, createPersistenceCoordinator, type ChatPersistence } from './application/persistence';
import type { SyncStorage } from './application/sync-storage';
import type { ReactionCache } from './application/reaction-cache';
import type { DifferencePort } from './application/chat-engine';
import { createDifferenceClient } from './adapters/server/difference-api';
import { createCustomReactClient, createReactsClient, ReactsError, type ReactsApi } from './adapters/server/reacts-api';
import { createReactPullClient } from './adapters/server/react-pull-api';
import { createReactPuller, type ReactPullApi, type ReactPuller } from './application/react-pull';
import { createReactSyncSchedule, type ReactSyncSchedule } from './application/react-sync-schedule';
import { createReactObserver, noopObserver, type ObserveSwitch } from './application/react-observe';
import { createReceiveProbe } from './application/receive-observe';
import { createHttpSink, type HttpSink, type HttpSinkOptions } from '@shared/observe/sink';
import type { ReactStateStore } from './application/react-apply';
import { createReactCatalogue } from './application/react-catalogue';
import { createReactUploads, type CustomReactApi, type PickedReact } from './application/react-uploads';
import type { ReactUploadRecord } from '../shared/domain/chat-domain';
import { mediaBaseUrl } from './adapters/media/base-url';
import { createHistorySync } from './application/history-sync';
import type { UploadCoordinationDeps, UploadManager } from './adapters/media/upload-coordination';

/** The only thing the wiring does to a session's source registry; each composition root owns the rest. */
/** After too_far, how many of the most recent chats (by snapshot head) get their newest page without being opened. */
export const PREFETCH_CHATS = 20;
/** Ruling R11: ENGINE_READY waits this long for HELLO_OK, then goes with the DB's `last` and the saved offset. */
export const READY_WAIT_MS = 2_000;

export interface SourceRegistry {
  clear(): void;
}

/** What a session hands the platform's upload manager; the platform adds how it reads sources and talks to media. */
export interface SessionUploadDeps<S extends SourceRegistry> {
  user: string;
  device: string;
  sources: S;
  engine: UploadCoordinationDeps['engine'];
  log: Logger;
  isCurrent(): boolean;
  progress(id: string, done: number, total: number): void;
  schedule: UploadCoordinationDeps['schedule'];
  now(): number;
  /** Media refused an upload because the account session ended: the session signs out. */
  sessionEnded(): void;
}

/** A platform's uploads: `S` is its source registry (paths on the desktop, Blobs in the browser). Without one, chat is text only. */
export interface AttachmentWiring<S extends SourceRegistry = SourceRegistry> {
  sources(): S;
  /** Per session: the registry and `isCurrent` belong to the session being opened. */
  inspect(sources: S, isCurrent: () => boolean): SessionResources['inspectAttachment'];
  /** Injected, not imported: each platform's upload manager reads its own sources, and the browser Worker bundle must stay free of Node modules. */
  createUploads(deps: SessionUploadDeps<S>): UploadManager;
  /** HELLO_OK.media → the base this platform's media client is given, or null (media off, chat unaffected). */
  mediaBase(raw: string | undefined): string | null;
}

const isReactionCache = (x: unknown): x is Pick<ReactionCache, 'markReactionPlayed' | 'applyReactState' | 'markReactStale' | 'staleReacts' | 'knownRevs' | 'allKnownReactRevs'> =>
  typeof x === 'object' && x !== null && 'markReactionPlayed' in x && 'applyReactState' in x && 'markReactStale' in x && 'staleReacts' in x && 'knownRevs' in x;

/** What a session's store must do: the outbox/view saves and the v1 sync tables (account_store, conv_state, conv_receipts). */
export type SessionStore = ChatPersistence & SyncStorage;

export interface SessionWiringDeps<S extends SourceRegistry = SourceRegistry> {
  openStore(sources: SourceRegistry): Promise<SessionStore>;
  /**
   * HELLO_OK.media → this connection's getDifference client, or null (no catch-up until a connection names one).
   * Default: the loopback core base with this device's Bearer token, like desktop media. The browser passes its own:
   * the page origin's /api, where the web server adds the session's identity from its cookie.
   */
  createDifference?(raw: string | undefined, who: { user: string; device: string }): DifferencePort | null;
  /**
   * Test harness only: present when CHAT_OBSERVE=1 (desktop env) or the page was opened with ?observe=1 (web). Each session then builds a
   * reaction observer that writes the sync events to `log` at debug (`chat.react_obs`). Absent: `noopObserver`, nothing is emitted.
   */
  observe?: ObserveSwitch;
  /** Test seam: the collector sink of a session (default: the HTTP sink). */
  createObserveSink?(opts: HttpSinkOptions): HttpSink;
  /**
   * The platform's say on the scheduled reaction sync (spec §6): false while the app is in the background, on low power or on a
   * metered link. Absent: allowed. The session adds its own conditions (online, no priority pull running).
   */
  reactSyncAllowed?(): boolean;
  /** The react catalogue client per connection (default: HELLO_OK.media with the device token); the browser uses /api. */
  createReacts?(raw: string | undefined, who: { user: string; device: string }): ReactsApi | null;
  /** POST /reacts/pull per connection; the same base and identity as createReacts (the browser uses /api). */
  createReactPull?(raw: string | undefined, who: { user: string; device: string }): ReactPullApi | null;
  /** POST /reacts/custom and DELETE /reacts/{key} per connection; the same base and identity as createReacts. */
  createCustomReacts?(raw: string | undefined, who: { user: string; device: string }): CustomReactApi | null;
  /**
   * The platform's kept files of custom react uploads (desktop: paths; web: blob keys, Ruling R5): upload one with
   * purpose "react" over this connection's media base (resumable), and forget it. Absent: no custom react uploads.
   */
  reactFiles?: {
    upload(row: ReactUploadRecord, mediaBase: string, identity: SessionIdentity, signal: AbortSignal): Promise<{ mediaId: string; stillMediaId?: string }>;
    discard(row: { filePath: string | null }): Promise<void>;
    stage?(pick: SelectedReact, identity: SessionIdentity): Promise<PickedReact>;
    saveStill?(identity: SessionIdentity, mediaId: string, bytes: Uint8Array): Promise<void>;
  };
  /** My react uploads changed (newest first). */
  reactUploadsChanged?(rows: ReactUploadRecord[]): void;
  /** The react catalogue was saved from the server's answer: the whole stored catalogue, for the picker. */
  reactsChanged?(rows: ReactRecord[]): void;
  connect: Connect;
  /** A valid access token for the chat server's HELLO; rejects with a `code` (`session_ended` ends the session). */
  getToken(): Promise<string>;
  /** The account service ended the session (the client stopped for good): the host should sign out. */
  onSignedOut?(): void;
  /** Replaces the TCP client wholesale; the desktop runtime's tests inject theirs here. */
  createClient?(opts: ClientOptions): ChatClient;
  attachments?: AttachmentWiring<S>;
  log: Logger;
  post(message: FromChat): void;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
}

export interface SessionOpener {
  (identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources>;
  /** Share the status de-duplication with the session's own status posts. */
  postOffline(): void;
  postUnavailable(): void;
}

interface Connection {
  state: Exclude<ConnState, 'signedOut'> | 'storage_full' | 'sync_failed';
  node: string | null;
  /** Validated media base URL from the current HELLO_OK; null while offline or when the server's was refused. */
  mediaBase: string | null;
}

interface Session {
  engine: Engine;
  client: ChatClient;
  conn: Connection;
  isCurrent(): boolean;
}

type Uploads = Pick<UploadManager, 'kick' | 'abort' | 'stop' | 'failAll' | 'resetAttempts'>;

const NO_UPLOADS: Uploads = { kick: () => undefined, abort: () => undefined, stop: () => undefined, failAll: () => undefined, resetAttempts: () => undefined };

export function createSessionResources<S extends SourceRegistry>(deps: SessionWiringDeps<S>): SessionOpener {
  const makeClient = deps.createClient ?? createChatClientCore;
  const { now, schedule, attachments } = deps;

  function pending(s: Session): number {
    let n = 0;
    for (const e of s.engine.outbox.values()) if (e.state !== 'failed') n++;
    return n;
  }

  // A status rides along with every change so the pending count stays right; most changes leave it as it was.
  let lastStatus = '';
  function postStatus(s: Session) {
    if (!s.isCurrent()) return;
    const status = { type: 'status', state: s.conn.state, node: s.conn.node, pending: pending(s), mediaBase: s.conn.mediaBase } as const;
    const key = `${status.state}|${status.node}|${status.pending}|${status.mediaBase}`;
    if (key === lastStatus) return;
    lastStatus = key;
    deps.post(status);
  }

  const connected = (conn: Connection) => conn.state !== 'offline' && conn.state !== 'connecting';

  function postOffline() {
    lastStatus = '';
    deps.post({ type: 'status', state: 'offline', node: null, pending: 0, mediaBase: null });
  }

  function postUnavailable() {
    lastStatus = '';
    deps.post({ type: 'status', state: 'unavailable', node: null, pending: 0, mediaBase: null });
  }

  async function openSession(identity: SessionIdentity, isCurrent: () => boolean): Promise<SessionResources> {
    const media = attachments && { wiring: attachments, sources: attachments.sources() };
    const sources: SourceRegistry = media?.sources ?? { clear: () => undefined };
    let persistence: SessionStore;
    try {
      persistence = await deps.openStore(sources);
    } catch (err) {
      sources.clear();
      throw new SessionOpenUnavailable(err);
    }
    const restored = await persistence.load();
    const [pts, syncedIds, receipts] = await Promise.all([persistence.loadPts(), persistence.loadSyncedIds(), persistence.loadReceipts()]);
    const held = [...restored.outbox.keys()].map(Number).filter(Number.isSafeInteger);
    restored.ids.last = Math.max(restored.ids.last, ...held);
    const { ids } = restored;
    const { user, device, servers } = identity;
    const conn: Connection = { state: 'offline', node: null, mediaBase: null };
    let current: Session | null = null;
    let client: ChatClient | null = null;
    let applicationEngine: Engine | null = null;
    let signedOut = false;
    // The client and an upload refused with 401 can both report the end of the session; the host hears it once.
    const signOut = () => {
      if (signedOut || !isCurrent()) return;
      signedOut = true;
      deps.onSignedOut?.();
    };
    const store = createPersistenceCoordinator({ persistence,
      capture: () => ({ convs: applicationEngine?.convs ?? restored.convs, outbox: applicationEngine?.outbox ?? restored.outbox, ids }),
    });
    const makeDifference = deps.createDifference ?? ((raw: string | undefined, who: { user: string; device: string }) => {
      const base = mediaBaseUrl(raw);
      return base === null ? null : createDifferenceClient({ base, ...who, token: deps.getToken });
    });
    // Per connection: HELLO_OK names the HTTP base before the engine hears onConnected.
    let difference: DifferencePort | null = null;
    const makeReacts = deps.createReacts ?? ((raw: string | undefined, who: { user: string; device: string }) => {
      const base = mediaBaseUrl(raw);
      const saveStill = deps.reactFiles?.saveStill;
      return base === null ? null : createReactsClient({
        base, ...who, token: deps.getToken,
        ...(saveStill && { saveStill: (mediaId, bytes) => saveStill(identity, mediaId, bytes) }),
      });
    });
    let reactsApi: ReactsApi | null = null;
    const makeCustomReacts = deps.createCustomReacts ?? ((raw: string | undefined, who: { user: string; device: string }) => {
      const base = mediaBaseUrl(raw);
      return base === null ? null : createCustomReactClient({ base, ...who, token: deps.getToken });
    });
    let customApi: CustomReactApi | null = null;
    let reactMediaBase: string | null = null;
    const reactsNow = (): ReactsApi => {
      if (!reactsApi) throw new ReactsError('unavailable', null);
      return reactsApi;
    };
    const catalogue = createReactCatalogue({
      user,
      api: { list: (since, keys) => reactsNow().list(since, keys), byKey: (key) => reactsNow().byKey(key) },
      store: persistence as unknown as Parameters<typeof createReactCatalogue>[0]['store'],
      download: (r) => reactsNow().still(r),
      log: deps.log,
    });
    // Kept only when the store keeps the catalogue (both storage adapters do; test fakes may not).
    let reactWiring: ReactCatalogueWiring | null = null;
    const offline = () => new ReactsError('unavailable', null);
    const files = deps.reactFiles;
    const reactLifetime = new AbortController();
    const stage = files?.stage;
    const reactUploads = files && isUploadStore(persistence)
      ? createReactUploads({
          store: persistence as unknown as Parameters<typeof createReactUploads>[0]['store'],
          api: {
            custom: (req) => (customApi ? customApi.custom(req) : Promise.reject(offline())),
            remove: (key) => (customApi ? customApi.remove(key) : Promise.reject(offline())),
          },
          upload: (row) => (reactMediaBase !== null ? files.upload(row, reactMediaBase, identity, reactLifetime.signal) : Promise.reject(offline())),
          discard: (row) => files.discard(row),
          keepReadyStill: !files.saveStill,
          newId: () => crypto.randomUUID(),
          now,
          log: deps.log,
        })
      : undefined;
    reactUploads?.onChange(({ uploads, ready }) => {
      if (!isCurrent()) return;
      deps.reactUploadsChanged?.(uploads);
      // The new react is in the store: the catalogue reads it so the picker lists it and a tap knows its id.
      if (ready) void catalogue.refresh().then(() => catalogue.need(ready.reactKey)).catch(() => undefined);
    });
    // The store's one rule for a reaction state (ACK or pull); every emoji it names is looked up in the catalogue.
    const applyState: ReactStateStore['applyReactState'] = (conv, msgs, opts) => {
      for (const m of msgs) for (const key of Object.keys(m.counts)) catalogue.need(key);
      return (persistence as unknown as ReactionCache).applyReactState(conv, msgs, opts);
    };
    // v10: the receiver pulls by rev over HTTP and hears the Page's view; absent when the store keeps no reactions.
    let reactPullApi: ReactPullApi | null = null;
    const makeReactPull = deps.createReactPull ?? ((raw: string | undefined, who: { user: string; device: string }) => {
      const base = mediaBaseUrl(raw);
      return base === null ? null : createReactPullClient({ base, ...who, token: deps.getToken });
    });
    const reactPullNow: ReactPullApi = { pull: (req) => (reactPullApi ? reactPullApi.pull(req) : Promise.reject(new ReactsError('unavailable', null))) };
    // The source of a reaction state does not matter to the window: whenever the store took a newer one (a pull, an ACK), the window
    // re-reads those chats once the write is durable.
    const postReactionChange = (event: ReactEvent, convs: Iterable<number>) => {
      const unique = new Set(convs);
      void store.flush().then((durable) => {
        if (durable === false || !isCurrent()) return;
        deps.post({ type: 'reactEvent', event });
        for (const conv of unique) deps.post({ type: 'changed', convId: conv });
      }).catch(() => undefined);
    };
    const postApplied = (applied: AppliedReact[], effects: Map<string, 'big'>) => {
      postReactionChange({
        type: 'reactsApplied',
        applied: applied.map((a) => ({
          conv: a.conv, serverId: a.serverId, rev: a.rev, added: a.added,
          ...(effects.has(`${a.conv}:${a.serverId}`) && { effect: 'big' as const }),
        })),
      }, applied.map((a) => a.conv));
    };
    const postReactEvent = (event: ReactEvent) => {
      if (event.type === 'ack' && event.ack.status === 'OK') {
        postReactionChange(event, event.ack.msgs.length ? [event.ack.conv] : []);
      } else {
        deps.post({ type: 'reactEvent', event });
      }
    };
    // The events also go to the collector (HTTP, batched, never throws); the sink is built only when observing is on.
    const observeSink = deps.observe ? (deps.createObserveSink ?? createHttpSink)({ ...(deps.observe.url && { url: deps.observe.url }), warn: (event, fields) => deps.log.warn(event, fields) }) : null;
    const observer = deps.observe ? createReactObserver({ log: deps.log, user: () => user, device, runId: deps.observe.runId, ...(observeSink && { sink: (e) => observeSink.push(e) }) }) : noopObserver;
    // ui.recv rows and receive_p95: a message another member sent, as it arrives.
    const receiveProbe = deps.observe ? createReceiveProbe({ observe: observer, me: () => user, now: () => Date.now(), setTimer: schedule }) : null;
    const puller: ReactPuller | null = isReactionCache(persistence)
      ? createReactPuller({
          api: reactPullNow,
          observe: observer,
          // The same wrapped rule as the schedule's: an emoji that only a pull brings is looked up in the catalogue too.
          store: {
            applyReactState: applyState,
            markReactStale: (conv, items) => persistence.markReactStale(conv, items),
            staleReacts: (conv) => persistence.staleReacts(conv),
            knownRevs: (conv, ids) => persistence.knownRevs(conv, ids),
            ...(persistence.allKnownReactRevs && { allKnownReactRevs: persistence.allKnownReactRevs.bind(persistence) }),
          },
          setTimer: schedule,
          now,
          me: () => user,
          applied: postApplied,
          // R4: the window draws the pulled state now; the write, the animation and the re-read follow once it is durable.
          // `who` only comes on my own messages, so the state decides whether the named rows are kept.
          early: (conv, msgs) => {
            if (!isCurrent()) return;
            const drawn = msgs.map((m) => ({ msg: m.msg, rev: m.rev, rows: reactViewRows(storedRowsOf(user, m, true)) }));
            deps.post({ type: 'reactEvent', event: { type: 'reactsPulled', conv, msgs: drawn } });
          },
          // A stale mark can raise the chat's reaction badge: the window reads the list again once the write is durable.
          marked: (conv) => {
            void store.flush().then((durable) => {
              if (durable !== false && isCurrent()) deps.post({ type: 'changed', convId: conv });
            }).catch(() => undefined);
          },
        })
      : null;
    // §6: the safety net under SIGNALs, on the receiver's background queue. Starts with the session, stops with it.
    const reactSync: ReactSyncSchedule | null = puller && isDueStore(persistence)
      ? createReactSyncSchedule({
          store: { dueReactChats: (n, limit) => persistence.dueReactChats(n, limit), staleReacts: (c) => persistence.staleReacts(c), applyReactState: applyState },
          queues: puller.queues,
          api: reactPullNow,
          now,
          observe: observer,
          setTimer: schedule,
          canRun: () => isCurrent() && conn.state === 'online' && !puller.queues.priorityBusy() && (deps.reactSyncAllowed?.() ?? true),
          isOpen: (conv) => puller.isOpen(conv),
          applied: (applied) => postApplied(applied, new Map()),
          failed: (err, conv) => deps.log.warn('chat.react_sync_failed', { ...(conv !== undefined && { conv }), reason: err instanceof Error ? err.message : String(err) }),
        })
      : null;
    const saveApplicationState = (hash?: { clientMsgId: string; sha256: string }) => store.saveState(hash);
    // After a too_far snapshot: the chats whose newest page loads once catch-up is done.
    let prefetchOwed: number[] | null = null;
    // ENGINE_READY waits for the first HELLO_OK of this engine, at most READY_WAIT_MS (R11).
    const firstHello = (() => {
      let resolve!: (h: { serverTs: number; lastClientMsgId?: string } | null) => void;
      const promise = new Promise<{ serverTs: number; lastClientMsgId?: string } | null>((r) => { resolve = r; });
      return { promise, resolve };
    })();
    const engine = createEngine(
      {
        user,
        device,
        isCurrent,
        send: (type, payload) => client?.send(type, payload),
        persistState: saveApplicationState,
        hello: (h) => firstHello.resolve(h),
        // Per chat, for the Page's ≥ 50 rule (R5) and the v1/6 send state.
        sendState: (convId, { pending, sendState, retryAfterMs }) => deps.post({ type: 'sendState', convId, pending, sendState, ...(retryAfterMs !== undefined && { retryAfterMs }) }),
        stage: (entry, stage, fields) => deps.log.info('chat.send_stage', { clientMsgId: entry.clientMsgId, stage, ...fields }),
        schedule,
        now,
        applyUpdates: (page) => persistence.applyUpdates(page),
        difference: () => difference,
        saveServerOffset: (offsetMs) => persistence.saveServerOffset(offsetMs),
        saveReceipts: (rows) => persistence.saveReceipts(rows),
        // v1/4: committed reaction sets (with the taps behind them), a REACT batch's ACK, caught up, my message ACKed: the Page's lane.
        received: (updates) => { receiveProbe?.received(updates); reactWiring?.updates(updates); },
        // v10: an ACK's counts go through the same store rule as a pull's; a store with no reactions keeps nothing.
        ...(isReactionCache(persistence) && { applyReactState: applyState }),
        // v10: REACT_SIGNAL goes to the receiver (dirty set, throttled pull, or react_stale).
        reactSignal: (signal) => puller?.signal(signal, user),
        react: postReactEvent,
        // G3: the device session ended (HTTP 401 on getDifference): queues stopped, rows kept, the host shows the login.
        sessionEnded: () => signOut(),
        // D2: the snapshot is saved and a new loop runs from its pts. The cleared chats reload 50 per page when opened
        // (history_from is NULL).
        tooFar: ({ pts: snapPts, convs, cleared }) => {
          deps.log.info('chat.difference_too_far', { pts: snapPts, convs: convs.length, cleared: cleared.length });
          // Previews and unread counts for the most recent chats (Zalo shows them on a fresh login). They load once the
          // new loop has caught up, never alongside it; the others load when opened.
          // Recency is the last message's time: server_id only counts a chat's messages (a dead busy group is not recent).
          prefetchOwed = [...convs].filter((h) => h.lastServerId > 0)
            .sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || b.lastServerId - a.lastServerId)
            .slice(0, PREFETCH_CHATS).map((h) => h.convId);
        },
        changed: (convId) => {
          // Only once what it reports is written: the window re-reads the DB when it hears this.
          void store
            .flush()
            .then((durable) => {
              if (durable !== false && isCurrent()) deps.post({ type: 'changed', convId });
            })
            .catch(() => undefined);
          if (current) postStatus(current);
        },
        phase: (phase) => {
          conn.state = phase;
          if (current) postStatus(current);
          // Chats opened before this connection could fetch their newest page (G7) ask again now.
          if (phase === 'online') void history.retry().catch(() => undefined);
          // Custom react uploads interrupted by a restart or a drop continue (uploading) or re-post (processing).
          if (phase === 'online') void reactUploads?.resume().catch(() => undefined);
          if (phase === 'online' && prefetchOwed) {
            const convIds = prefetchOwed;
            prefetchOwed = null;
            void history.prefetch(convIds).catch(() => undefined);
          }
        },
      },
      { convs: restored.convs, outbox: restored.outbox, pts, syncedIds, receipts },
    );
    applicationEngine = engine;
    // G7: history pages come over the same HTTP client as getDifference; they never move synced_id or pts.
    const history = createHistorySync({
      store: persistence,
      api: () => {
        const client = difference;
        return client?.history ? { history: (convId, before) => client.history!(convId, before) } : null;
      },
      changed: (convId) => {
        void store.flush().then((durable) => {
          if (durable !== false && isCurrent()) deps.post({ type: 'changed', convId });
        }).catch(() => undefined);
      },
      reactions: (rows) => reactWiring?.rows(rows),
      log: deps.log,
    });
    // The v1 react catalogue (HTTP, §6.5) is synced on every connect and asked about every react key a message shows.
    if (isCatalogueStore(persistence)) {
      if (deps.reactsChanged) catalogue.onReady(deps.reactsChanged);
      reactWiring = wireReactCatalogue({ catalogue, log: deps.log });
      reactWiring.attach(engine);
    }
    const uploads: Uploads = media
      ? media.wiring.createUploads({
          user,
          device,
          sources: media.sources,
          engine,
          log: deps.log,
          isCurrent: () => current !== null && isCurrent(),
          progress: (clientMsgId, done, total) => deps.post({ type: 'uploadProgress', clientMsgId, done, total }),
          schedule,
          now,
          sessionEnded: signOut,
        })
      : NO_UPLOADS;
    client = makeClient({
      servers,
      getToken: deps.getToken,
      user,
      device,
      engine,
      // HELLO carries the committed pts, so the server knows where this device's pushes resume.
      pts: () => engine.pts,
      connect: deps.connect,
      onState: (state, node, mediaUrl) => {
        if (!isCurrent()) return;
        if (state === 'signedOut') { signOut(); return; }
        // Before onConnected: the engine's 'login'/'reconnect' getDifference uses this connection's base.
        difference = state === 'syncing' ? makeDifference(mediaUrl, { user, device }) : null;
        reactsApi = state === 'syncing' ? makeReacts(mediaUrl, { user, device }) : null;
        reactPullApi = state === 'syncing' ? makeReactPull(mediaUrl, { user, device }) : null;
        customApi = state === 'syncing' ? makeCustomReacts(mediaUrl, { user, device }) : null;
        reactMediaBase = state === 'syncing' && media ? media.wiring.mediaBase(mediaUrl) : null;
        // 'syncing' and 'online' come from the engine's phase; the client only knows the socket.
        if (state !== 'offline' && state !== 'connecting' && state !== 'syncing') return;
        conn.state = state;
        conn.node = state === 'syncing' ? node : null;
        conn.mediaBase = state === 'syncing' && media ? media.wiring.mediaBase(mediaUrl) : null;
        if (media && mediaUrl !== undefined && conn.mediaBase === null) deps.log.warn('chat.media_base_refused', { media: mediaUrl.slice(0, 256) });
        if (state === 'syncing' && conn.mediaBase) uploads.kick(conn.mediaBase);
        else if (state === 'syncing') uploads.failAll();
        else uploads.abort();
        if (current) postStatus(current);
      },
      onProtocolError: (reason) => deps.log.warn('chat.protocol_error', { reason }),
    });
    /** ENGINE_READY (spec §6.3): the Page arms its id clock with it and sends what it held, after these rows. */
    async function postEngineReady() {
      const saved = await persistence.loadServerOffset().catch(() => 0);
      const cancel = schedule(() => firstHello.resolve(null), READY_WAIT_MS);
      const hello = await firstHello.promise;
      cancel();
      if (!isCurrent()) return;
      const serverLast = Number(hello?.lastClientMsgId);
      const serverOffset = hello && hello.serverTs > 0 ? hello.serverTs - now() : saved;
      // F3: max(DB, HELLO_OK.last_client_msg_id). Offline (R11): max(DB, now + saved offset); ids are clock-based, so
      // reuse needs the clock to go back, and a rare id_reused fails one bubble.
      const last = hello
        ? Math.max(ids.last, Number.isSafeInteger(serverLast) ? serverLast : 0)
        : Math.max(ids.last, Math.floor(now() + saved));
      const unsent = [...engine.outbox.values()].sort((a, b) => byClientMsgId(a.clientMsgId, b.clientMsgId))
        .slice(0, MAX_DAL_UNSENT).map((e) => ({ clientMsgId: e.clientMsgId, convId: e.convId, status: e.state }));
      deps.post({ type: 'engineReady', last, serverOffset: Math.round(serverOffset), unsent });
      for (const convId of new Set(unsent.map((u) => u.convId))) {
        const { pending, sendState } = engine.sendStatus(convId);
        deps.post({ type: 'sendState', convId, pending, sendState });
      }
    }
    current = { engine, client, conn, isCurrent };
    const s = current;
    return {
      engine,
      ...(puller && { reactView: (view: ReactView) => puller.view(view), reactPull: () => puller.pullPriority() }),
      markReactionPlayed: async (convId, seq, rev) => {
        if (isReactionCache(persistence)) await persistence.markReactionPlayed(convId, seq, rev);
      },
      connected: () => connected(conn),
      mediaAvailable: () => media !== undefined && conn.mediaBase !== null,
      inspectAttachment: media ? media.wiring.inspect(media.sources, isCurrent) : async () => null,
      kickAttachments: () => uploads.kick(conn.mediaBase),
      resetAttachment: (id) => uploads.resetAttempts(id),
      start: () => {
        lastStatus = '';
        postStatus(s);
        s.client.start();
        reactSync?.start();
        void postEngineReady();
      },
      halt: () => { reactLifetime.abort(); puller?.stop(); reactSync?.stop(); uploads.stop(); s.client.stop(); },
      reconnect: () => s.client.reconnectNow(),
      front: () => engine.front(),
      history: (convId, older, beforeSeq) => (older ? history.older(convId, beforeSeq) : history.open(convId)),
      ...(reactUploads && { reactUploads }),
      reactCatalogue: catalogue,
      ...(reactUploads && stage && { stageReact: async (pick: SelectedReact) => {
        const kept = await stage(pick, identity);
        try {
          if (!isCurrent()) throw new SessionFailure('unavailable');
          const { uploadId } = await reactUploads.add(kept);
          return { uploadId };
        } catch (err) {
          if (kept.filePath !== null) await files.discard(kept).catch(() => undefined);
          throw err;
        }
      } }),
      flush: () => store.flush(),
      // The session is over: what the sink still holds goes out now (it also stops its timer), or the last second of events is lost.
      dispose: () => { store.invalidate(); sources.clear(); void observeSink?.dispose(); },
    };
  }

  return Object.assign(openSession, { postOffline, postUnavailable });
}

/** The store lists the chats due for the scheduled reaction sync (both storage adapters do; test fakes may not). */
const isDueStore = (x: unknown): x is Pick<ReactionCache, 'dueReactChats' | 'staleReacts'> =>
  typeof x === 'object' && x !== null && 'dueReactChats' in x && 'staleReacts' in x;

/** The session's persistence keeps the v1 react catalogue (both storage adapters do; test fakes may not). */
function isCatalogueStore(x: unknown): boolean {
  return typeof x === 'object' && x !== null && 'upsertReacts' in x && 'reacts' in x && 'reactsRev' in x && 'setReactStill' in x;
}

function isUploadStore(x: unknown): boolean {
  return typeof x === 'object' && x !== null && 'reactUploads' in x && 'saveReactUpload' in x && 'finishReactUpload' in x;
}

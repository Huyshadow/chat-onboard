import type { ReactPart, ReactPartName, ReactPartRef, ReactRecord } from '@shared/domain/chat-domain';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { createPartQueue, type PartQueue, type PartQueueDeps } from './part-queue';
import type { ReactionCache } from './reaction-cache';

// The v1 react catalogue on the device (spec §6.5, ERD `reacts`). The server lists builtins + mine; someone else's custom
// react is looked up by key the first time a message uses it (§8.14). Each version's parts (idle, hover, ...) are
// downloaded once per rev by the part queue (stills first, animations after) and recorded as `localPath` on the row;
// until then the pill draws a placeholder. A replace (rev + 1, new bytes) drops the old paths and downloads the new
// parts; a delete keeps drawing the react on old messages and only hides it in the picker.

// The catalogue port (the HTTP client in adapters/server/reacts-api.ts implements it).

/**
 * One react as the server's catalogue shows it: its newest version. `staticPath` / `animationPath` are the server's
 * paths (a builtin's bundled asset, `media/<id>` for a custom react's file), not a local download.
 */
export interface CatalogueReact {
  reactKey: string;
  reactId: string;
  name: string;
  ownerId: string | null;
  rev: number;
  deleted: boolean;
  renderer: string;
  staticPath: string;
  animationPath: string | null;
  sha256: string;
  parts: Partial<Record<ReactPartName, ReactPartRef>>;
}

export interface CataloguePage {
  reacts: CatalogueReact[];
  /** The cursor for the next call's sinceRev. */
  rev: number;
}

export interface ReactsApi {
  /** GET /reacts?since_rev=&keys=: builtins + mine (+ `keys` I can see), changed after sinceRev. */
  list(sinceRev: number, keys?: readonly string[]): Promise<CataloguePage>;
  /** GET /reacts/{key}: null when I cannot see it (404, §8.14). */
  byKey(reactKey: string): Promise<CatalogueReact | null>;
  /**
   * GET /media/<mediaId>: one part's bytes, read up to `min(maxBytes, 10 MB)`. A longer body rejects (unavailable), a 4xx
   * rejects with its kind; the caller checks the bytes against the catalogue (`checkPart`) and logs the reason.
   */
  part(mediaId: string, maxBytes: number): Promise<Uint8Array>;
}

/** The most stored other-owner keys one sync asks about (the server's cap is 500). */
export const MAX_SYNC_KEYS = 500;

export interface ReactCatalogueDeps {
  /** The signed-in user: their own reacts come with every sync; other owners' are asked for by key. */
  user: string;
  api: Pick<ReactsApi, 'list' | 'byKey'>;
  store: Pick<ReactionCache, 'reacts' | 'upsertReacts' | 'reactsRev' | 'setReactPart'>;
  /**
   * The part download queue's inputs (the catalogue owns the queue: a saved part re-reads the catalogue). Absent: the
   * catalogue is stored and listed but no part is downloaded (tests of the stores, a platform with no part files).
   */
  parts?: Omit<PartQueueDeps, 'store' | 'log' | 'onSaved'>;
  log: PartQueueDeps['log'];
  /**
   * The sha256 of the part this build bundles (the six bar reacts), or null. A stored part with that sha256 counts as
   * downloaded (`localPath` = `bundled:<key>/<part>`) and is never fetched; a different one downloads like any other.
   */
  bundled?: (reactKey: string, part: ReactPartName) => string | null;
  /** `react.*` events for the collector (the log lines stay); default: `noopObserver`. */
  observe?: ReactObserver;
}

export interface ReactCatalogue {
  /** Reads the stored catalogue (start of a session, before any connection); onReady hears it. */
  load(): Promise<void>;
  /** Reads the stored catalogue again after someone else wrote it (an upload became ready); onReady hears it. */
  refresh(): Promise<void>;
  /** Login / reconnect: the delta since the stored cursor (all of it while a stored row has no parts), then queues every part that is missing. */
  sync(): Promise<void>;
  /** A message uses `reactKey`: look it up when unknown, and move its missing parts to the front of the download queue. */
  need(reactKey: string): void;
  /** Gets the whole stored catalogue (ordered by reactId) after each change; returns the unsubscribe. */
  onReady(cb: (rows: ReactRecord[]) => void): () => void;
  /** The stored catalogue as last read (empty until the first read). */
  rows(): ReactRecord[];
  /** Resolves when every lookup and download started so far has finished (tests, shutdown). */
  settled(): Promise<void>;
  /** The session is over: no more downloads start. */
  stop(): void;
}

/** A server row as the device stores it: not downloaded yet (the store keeps the saved parts of the same rev). */
export const recordOf = (r: CatalogueReact): ReactRecord => ({
  reactKey: r.reactKey, reactId: r.reactId, name: r.name, ownerId: r.ownerId, rev: r.rev, deleted: r.deleted,
  renderer: r.renderer, staticPath: null, animationPath: r.animationPath, sha256: r.sha256, parts: r.parts,
});

export function createReactCatalogue(deps: ReactCatalogueDeps): ReactCatalogue {
  const observe = deps.observe ?? noopObserver;
  const listeners = new Set<(rows: ReactRecord[]) => void>();
  let known = new Map<string, ReactRecord>();
  let list: ReactRecord[] = [];
  // Keys the server answered 404 for: not asked again until the next sync (a later share of the chat may show them).
  const notFound = new Set<string>();
  const inflight = new Map<string, Promise<void>>();
  // Every job started and not finished yet, lookups waiting for the first read included (settled()).
  const tasks = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    tasks.add(p);
    void p.finally(() => tasks.delete(p)).catch(() => undefined);
    return p;
  };
  let loaded: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    list = await deps.store.reacts();
    known = new Map(list.map((r) => [r.reactKey, r]));
    for (const cb of [...listeners]) cb(list);
  }

  const load = () => (loaded ??= refresh().catch((err: unknown) => {
    loaded = null;
    throw err;
  }));

  // A burst of saved parts is one re-read: every save of this tick marks the catalogue dirty, one microtask reads it.
  let refreshDue = false;
  const partSaved = () => {
    if (refreshDue) return;
    refreshDue = true;
    queueMicrotask(() => {
      refreshDue = false;
      void track(refresh()).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { error: String(err) }));
    });
  };
  const queue: PartQueue | null = deps.parts
    ? createPartQueue({ ...deps.parts, store: deps.store, log: deps.log, observe, onSaved: partSaved })
    : null;

  const missing = (r: ReactRecord) => (Object.entries(r.parts) as [ReactPartName, ReactPart][]).filter(([, p]) => p.localPath === undefined);

  // Bundled parts being recorded (key/rev/part): a second look at the same stored row must not record them twice.
  const bundling = new Set<string>();
  const emit = (level: 'debug', event: string, fields: Record<string, unknown>): void => {
    deps.log[level](event, fields);
    observe.emit(event, fields);
  };

  /** Records a part this build bundles as downloaded (its sha256 is the server's): no fetch, the file is the build's own. */
  function markBundled(r: ReactRecord, name: ReactPartName): void {
    const id = `${r.reactKey}/${r.rev}/${name}`;
    if (bundling.has(id)) return;
    bundling.add(id);
    const job = deps.store.setReactPart(r.reactKey, r.rev, name, `bundled:${r.reactKey}/${name}`)
      .then((saved) => {
        if (saved) {
          emit('debug', 'react.part_bundled', { key: r.reactKey, part: name });
          partSaved();
        }
      })
      .catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey: r.reactKey, error: String(err) }))
      .finally(() => bundling.delete(id));
    void track(job);
  }

  /** Queues the parts of `r` that have no file: the still before everything else, the animations in the background. Returns how many it queued (a bundled part is recorded, not queued). */
  function enqueueParts(r: ReactRecord): number {
    let queued = 0;
    for (const [name, p] of missing(r)) {
      if (deps.bundled?.(r.reactKey, name) === p.sha256) {
        markBundled(r, name);
        continue;
      }
      queue?.enqueue(r.reactKey, r.rev, name, p, name === 'idle' ? 'high' : 'low');
      queued++;
    }
    return queued;
  }

  /** One job per key at a time; a failure is logged and leaves the placeholder. */
  function run(reactKey: string, job: () => Promise<void>): Promise<void> {
    const running = inflight.get(reactKey);
    if (running) return running;
    const p = job()
      .catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey, error: String(err) }))
      .finally(() => inflight.delete(reactKey));
    inflight.set(reactKey, p);
    return track(p);
  }

  /** Looks an unknown react up by key, stores it and puts its parts first in the queue. */
  function lookup(reactKey: string): Promise<void> {
    return run(reactKey, async () => {
      const r = await deps.api.byKey(reactKey);
      if (!r) {
        notFound.add(reactKey);
        return;
      }
      await deps.store.upsertReacts([recordOf(r)]);
      await refresh();
      const stored = known.get(reactKey);
      if (stored) enqueueParts(stored);
      queue?.front(reactKey);
    });
  }

  return {
    load: () => track(load()),
    refresh: () => track(refresh()),

    async sync() {
      const started = Date.now();
      await load();
      // A row stored before parts existed (a browser's older database) has none: ask for the whole catalogue again so it gets them.
      const since = list.some((r) => !r.deleted && Object.keys(r.parts).length === 0) ? 0 : await deps.store.reactsRev();
      const others = list.filter((r) => r.ownerId !== null && r.ownerId !== deps.user).slice(0, MAX_SYNC_KEYS).map((r) => r.reactKey);
      const page = await deps.api.list(since, others);
      await deps.store.upsertReacts(page.reacts.map(recordOf), page.rev);
      notFound.clear();
      await refresh();
      let queued = 0;
      for (const r of list) queued += enqueueParts(r);
      const fields = { since_rev: since, rev: page.rev, reacts: page.reacts.length, queued, ms: Date.now() - started };
      if (queued > 0) deps.log.info('react.catalog_synced', fields);
      else deps.log.debug('react.catalog_synced', fields);
      observe.emit('react.catalog_synced', fields);
    },

    need(reactKey) {
      void track(load().then(() => {
        const stored = known.get(reactKey);
        if (stored) {
          if (enqueueParts(stored) > 0) queue?.front(reactKey);
          return;
        }
        if (notFound.has(reactKey)) return;
        return lookup(reactKey);
      }).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey, error: String(err) })));
    },

    onReady(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    rows: () => list,

    async settled() {
      // A job may start another (a lookup, then its downloads): wait until none is left.
      for (;;) {
        while (tasks.size > 0) await Promise.all([...tasks].map((t) => t.catch(() => undefined)));
        await queue?.settled();
        if (tasks.size === 0) return;
      }
    },

    stop() {
      queue?.stop();
    },
  };
}

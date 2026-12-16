import type { ReactPart, ReactPartName, ReactPartRef, ReactRecord } from '@shared/domain/chat-domain';
import { noopObserver, type ReactObserver } from '@shared/observe/event';
import { createPartQueue, type PartQueue, type PartQueueDeps } from './part-queue';
import type { ReactionCache } from './reaction-cache';

// The v1 react catalogue on the device (spec §6.5, ERD `reacts`). The server lists builtins + mine; someone else's custom
// react is looked up by key the first time a message uses it (§8.14). Nothing is downloaded up front: a sync or a lookup
// only stores the rows (their parts with the server's hash, no file yet). A part (idle, hover, ...) is downloaded when the
// page needs it (`want(key, part)`: a pill with no still, a clip that is not on the device), by the part queue, at the front,
// once per rev, and recorded as `localPath` on the row (the picker's full panel also prefetches its reacts' parts, low priority,
// stills first; a `want` raises a prefetched job to high); until then the page draws a placeholder (or a generic effect for a
// tap). A part this build bundles with the server's hash counts as downloaded without a fetch. A replace (rev + 1, new bytes)
// drops the old paths, so the page wants the new parts again; a delete keeps drawing the react on old messages and only
// hides it in the picker.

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
  /** In [0, 1): the jitter of a key's lookup cooldown (default Math.random). */
  random?: () => number;
  /** How long after the session's first sync the builtins' stills and hovers are preloaded (default PRELOAD_DELAY_MS). */
  preloadDelayMs?: number;
  /** The session's first preload also waits for `online()` (its getDifference has ended), so the catch-up has the link to itself;
   * preloadDelayMs then counts from whichever of the two comes last. */
  preloadAfterOnline?: boolean;
  /** How long after the last sync the catalogue syncs again on its own (default CATALOGUE_REFRESH_MS). */
  refreshMs?: number;
}

/** Failed lookups of one key (network, 5xx, timeout; a 404 is an answer) before it cools down for LOOKUP_COOLDOWN_MS. */
const MAX_LOOKUP_TRIES = 5;
/** How long a key whose lookups keep failing is not asked for (x 0.8 to 1.2), so a pill re-rendering does not hammer the server. */
const LOOKUP_COOLDOWN_MS = 300_000;

/** The parts a prefetch asks for, one wave after the other: every still, then every hover clip, then every tap's pair. */
const PREFETCH_WAVES: readonly (readonly ReactPartName[])[] = [['idle'], ['hover'], ['center', 'around']];
/**
 * The preload after sign-in: every part of every builtin, in the order the page needs them (each still, each hover clip, each tap's
 * pair, then each long press's pair). Gzip on the wire makes the whole set about 2.6 MB; a device keeps it until a react changes.
 */
const PRELOAD_WAVES: readonly (readonly ReactPartName[])[] = [['idle'], ['hover'], ['center', 'around'], ['effect', 'activate']];
/** The preload starts this long after the session's first sync, so it does not compete with the start (Telegram Web K waits 7.5 s). */
export const PRELOAD_DELAY_MS = 3_000;
/**
 * A session that stays connected re-syncs this long (x 0.9 to 1.1) after its last sync, so a builtin added or replaced on the
 * server reaches it without a reconnect. Every sync (connect, delete, this timer) starts the wait again; offline, it is skipped.
 */
export const CATALOGUE_REFRESH_MS = 2 * 60 * 60 * 1000;

/** Saved parts are drawn at most this often: a burst of saves is one re-read now and one trailing re-read after this window. */
const REFRESH_WINDOW_MS = 100;

export interface ReactCatalogue {
  /** Reads the stored catalogue (start of a session, before any connection); onReady hears it. */
  load(): Promise<void>;
  /** Reads the stored catalogue again after someone else wrote it (an upload became ready); onReady hears it. */
  refresh(): Promise<void>;
  /** Login / reconnect (and on its own CATALOGUE_REFRESH_MS after the last sync): the delta since the stored cursor (all of it while a stored row has no parts), stored; a bundled part is recorded, none is downloaded. */
  sync(): Promise<void>;
  /** A message uses `reactKey`: look it up when unknown and store it. Downloads nothing (the page asks for the parts it draws with `want`). */
  need(reactKey: string): void;
  /**
   * The page wants this one part of `reactKey` now: looks the react up when unknown, then queues the part (high priority, at the
   * front) unless it is already on the device or bundled. Safe to call again and again: the queue holds one job per key, rev and part.
   * `missingFile`: the page failed to read the part's saved file. If the file is really gone (evicted, deleted), its path is cleared
   * and the part is downloaded again; if it is there, nothing changes.
   */
  want(reactKey: string, part: ReactPartName, opts?: { missingFile?: boolean }): void;
  /**
   * The page opened the full picker panel: queues the parts of these reacts at low priority, in this order, stills first, then the
   * hover clips, then each react's tap pair (`center`, `around`). Skips what is on the device or bundled and keys the server does not
   * show; an unknown key is looked up first. Never at the front: a `want` still comes first.
   */
  prefetch(reactKeys: readonly string[]): void;
  /** Gets the whole stored catalogue (ordered by reactId) after each change; returns the unsubscribe. */
  onReady(cb: (rows: ReactRecord[]) => void): () => void;
  /** The stored catalogue as last read (empty until the first read). */
  rows(): ReactRecord[];
  /** Resolves when every lookup and download started so far has finished (tests, shutdown). */
  settled(): Promise<void>;
  /** The connection's getDifference has ended (the engine went online): a first preload waiting for it (preloadAfterOnline) starts. */
  online(): void;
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
  /** Failed lookups in a row, by key; a key that reached MAX_LOOKUP_TRIES is in `lookupCooldown` until then. */
  const lookupTries = new Map<string, number>();
  const lookupCooldown = new Map<string, number>();
  const random = deps.random ?? Math.random;
  // Sign-out (stop): nothing new starts, and an answer that comes back after it is not stored.
  let stopped = false;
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

  const load = () => (loaded ??= refresh().then(cleanOnce, (err: unknown) => {
    loaded = null;
    if (!cleaned && deps.parts?.files.list) emit('warn', 'react.cleanup_skipped', { error: String(err) });
    throw err;
  }));

  // Desktop, once per session, inside the first load (every download waits for load, so nothing is saved meanwhile): deletes the
  // files no stored row names (a retired react's parts are kept: old messages still draw it) and the temp files of interrupted saves.
  // The folder is shared by every account on this machine; a file another account still uses is downloaded again when it is drawn.
  let cleaned = false;
  async function cleanOnce(): Promise<void> {
    const files = deps.parts?.files;
    if (cleaned || !files?.list || !files.remove) return;
    cleaned = true;
    try {
      const keep = new Set(list.flatMap((r) => Object.values(r.parts).map((p) => p!.sha256)));
      const { parts, temps } = await files.list();
      const orphans = parts.filter((sha) => !keep.has(sha));
      for (const name of [...temps, ...orphans]) await files.remove(name);
      emit('info', 'react.parts_cleaned', { removed: orphans.length, temps: temps.length, kept: parts.length - orphans.length });
    } catch (err) {
      emit('warn', 'react.parts_clean_failed', { error: String(err) });
    }
  }

  // A burst of saved parts is one re-read: every save of this tick marks the catalogue dirty, one microtask reads it. Reads are
  // at most one per REFRESH_WINDOW_MS (a prefetch saves dozens of parts): the first goes at once, the saves that follow inside the
  // window wait for one trailing read at its end, so the last save is always shown. `settled()` waits for that trailing read.
  let refreshDue = false;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;
  let trailing: { done: () => void } | null = null;
  const readSaved = (): void => {
    void track(refresh()).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { error: String(err) }));
    windowTimer = setTimeout(endWindow, REFRESH_WINDOW_MS);
  };
  function endWindow(): void {
    windowTimer = null;
    const wait = trailing;
    trailing = null;
    if (!wait) return;
    readSaved();
    wait.done();
  }
  // Made in the same tick as the save (not in the microtask): `settled()` must see it before it can return.
  const readLater = (): void => {
    if (trailing) return;
    let done!: () => void;
    void track(new Promise<void>((resolve) => { done = resolve; }));
    trailing = { done };
  };
  const partSaved = (saved?: { reactKey: string; rev: number; part: ReactPartName; localPath: string }) => {
    // The rows are re-read later (once per window): until then the part counts as saved, so a prefetch or the preload does not queue it again.
    if (saved) {
      const r = known.get(saved.reactKey);
      const p = r?.rev === saved.rev ? r.parts[saved.part] : undefined;
      if (r && p) known.set(r.reactKey, { ...r, parts: { ...r.parts, [saved.part]: { ...p, localPath: saved.localPath } } });
    }
    if (windowTimer !== null) readLater();
    if (refreshDue) return;
    refreshDue = true;
    queueMicrotask(() => {
      refreshDue = false;
      if (windowTimer === null) readSaved();
      else readLater();
    });
  };
  const queue: PartQueue | null = deps.parts
    ? createPartQueue({ ...deps.parts, store: deps.store, log: deps.log, observe, onSaved: (reactKey, rev, part, localPath) => partSaved({ reactKey, rev, part, localPath }) })
    : null;

  const missing = (r: ReactRecord) => (Object.entries(r.parts) as [ReactPartName, ReactPart][]).filter(([, p]) => p.localPath === undefined);

  // Bundled parts being recorded (key/rev/part): a second look at the same stored row must not record them twice.
  const bundling = new Set<string>();
  const emit = (level: 'debug' | 'info' | 'warn', event: string, fields: Record<string, unknown>): void => {
    deps.log[level](event, fields);
    observe.emit(event, fields);
  };

  /** Records a part this build bundles as downloaded (its sha256 is the server's): no fetch, the file is the build's own. */
  function markBundled(r: ReactRecord, name: ReactPartName): void {
    const id = `${r.reactKey}/${r.rev}/${name}`;
    if (bundling.has(id)) return;
    bundling.add(id);
    const localPath = `bundled:${r.reactKey}/${name}`;
    const job = deps.store.setReactPart(r.reactKey, r.rev, name, localPath)
      .then((saved) => {
        if (saved) {
          emit('debug', 'react.part_bundled', { key: r.reactKey, part: name });
          partSaved({ reactKey: r.reactKey, rev: r.rev, part: name, localPath });
        }
      })
      .catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey: r.reactKey, error: String(err) }))
      .finally(() => bundling.delete(id));
    void track(job);
  }

  /** Records every part of `r` that the build bundles with the server's hash; the others wait until the page wants them. */
  function recordBundled(r: ReactRecord): void {
    for (const [name, p] of missing(r)) if (deps.bundled?.(r.reactKey, name) === p.sha256) markBundled(r, name);
  }

  /** The page wants `name` of `r`: a part with no file is recorded as bundled or queued first in line. */
  function wantPart(r: ReactRecord, name: ReactPartName): void {
    const p = r.parts[name];
    if (!p || p.localPath !== undefined) return;
    if (deps.bundled?.(r.reactKey, name) === p.sha256) {
      markBundled(r, name);
      return;
    }
    queue?.enqueue(r.reactKey, r.rev, name, p, 'high');
    queue?.front(r.reactKey);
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

  /** Queues, low and wave after wave, the parts of `keys` not on the device (a bundled one is recorded instead); returns how many. */
  function queueWaves(keys: readonly string[], waves: readonly (readonly ReactPartName[])[]): number {
    let queued = 0;
    for (const wave of waves) {
      for (const key of keys) {
        const r = known.get(key);
        if (!r) continue;
        for (const name of wave) {
          const p = r.parts[name];
          if (!p || p.localPath !== undefined) continue;
          if (deps.bundled?.(key, name) === p.sha256) {
            markBundled(r, name);
            continue;
          }
          if (!queue) continue;
          queue.enqueue(key, r.rev, name, p, 'low');
          queued++;
        }
      }
    }
    return queued;
  }

  // PRELOAD_DELAY_MS after the first sync, and after each later sync that changed rows: every part of every builtin, low
  // (PRELOAD_WAVES), so every animation is on the device before it is needed. What is already saved is skipped (after a later sync
  // only the new or replaced builtins have parts left); a custom react is still downloaded when it is shown.
  let preloaded = false;
  let preloadTimer: ReturnType<typeof setTimeout> | null = null;
  // preloadAfterOnline: until the first online(), a preload a sync asked for waits here (true: that sync changed rows).
  let wentOnline = !deps.preloadAfterOnline;
  let preloadOwed: boolean | null = null;
  function schedulePreload(changed: boolean): void {
    if (!wentOnline) {
      preloadOwed = (preloadOwed ?? false) || changed;
      return;
    }
    if ((preloaded && !changed) || preloadTimer !== null || stopped) return;
    preloaded = true;
    preloadTimer = setTimeout(() => {
      preloadTimer = null;
      if (stopped) return;
      const keys = list.filter((r) => r.ownerId === null && !r.deleted).map((r) => r.reactKey);
      const queued = queueWaves(keys, PRELOAD_WAVES);
      emit('debug', 'react.prefetch', { reason: 'preload', keys: keys.length, queued });
    }, deps.preloadDelayMs ?? PRELOAD_DELAY_MS);
  }

  // The next sync on its own, CATALOGUE_REFRESH_MS after the last one ended (armed by the first sync, not before).
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRefresh(): void {
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    refreshTimer = null;
    if (stopped) return;
    const waitMs = Math.round((deps.refreshMs ?? CATALOGUE_REFRESH_MS) * (0.9 + 0.2 * random()));
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (stopped) return;
      // Offline: the reconnect syncs anyway; wait one more period.
      if (deps.parts && !deps.parts.online()) {
        scheduleRefresh();
        return;
      }
      void track(sync()).catch(() => undefined);
    }, waitMs);
  }

  async function sync(): Promise<void> {
    try {
      await syncOnce();
    } finally {
      scheduleRefresh();
    }
  }

  async function syncOnce(): Promise<void> {
    const started = Date.now();
    // Which step failed, for react.catalog_sync_failed: the stored rows, the cursor, GET /reacts or the store write.
    let step: 'load' | 'cursor' | 'list' | 'store' = 'load';
    let since: number | null = null;
    let page: Awaited<ReturnType<typeof deps.api.list>>;
    try {
      await load();
      step = 'cursor';
      // A row stored before parts existed (a browser's older database) has none: ask for the whole catalogue again so it gets them.
      since = list.some((r) => !r.deleted && Object.keys(r.parts).length === 0) ? 0 : await deps.store.reactsRev();
      const others = list.filter((r) => r.ownerId !== null && r.ownerId !== deps.user).slice(0, MAX_SYNC_KEYS).map((r) => r.reactKey);
      if (stopped) return;
      step = 'list';
      page = await deps.api.list(since, others);
      if (stopped) return;
      step = 'store';
      await deps.store.upsertReacts(page.reacts.map(recordOf), page.rev);
    } catch (err) {
      if (stopped) return;
      const e = err as { status?: unknown; kind?: unknown } | null;
      emit('warn', 'react.catalog_sync_failed', {
        since_rev: since, step, status: typeof e?.status === 'number' ? e.status : null, kind: typeof e?.kind === 'string' ? e.kind : null,
        error: String(err).slice(0, 200), ms: Date.now() - started,
      });
      throw err;
    }
    notFound.clear();
    await refresh();
    for (const r of list) recordBundled(r);
    const fields = { since_rev: since, rev: page.rev, reacts: page.reacts.length, ms: Date.now() - started };
    if (page.reacts.length > 0) deps.log.info('react.catalog_synced', fields);
    else deps.log.debug('react.catalog_synced', fields);
    observe.emit('react.catalog_synced', fields);
    schedulePreload(page.reacts.length > 0);
  }

  /** Looks an unknown react up by key and stores it. */
  function lookup(reactKey: string): Promise<void> {
    if (stopped || (lookupCooldown.get(reactKey) ?? 0) > Date.now()) return Promise.resolve();
    lookupCooldown.delete(reactKey);
    return run(reactKey, async () => {
      let r: Awaited<ReturnType<typeof deps.api.byKey>>;
      try {
        r = await deps.api.byKey(reactKey);
      } catch (err) {
        if (stopped) return;
        const tries = (lookupTries.get(reactKey) ?? 0) + 1;
        if (tries >= MAX_LOOKUP_TRIES) {
          const cooldownMs = Math.round(LOOKUP_COOLDOWN_MS * (0.8 + 0.4 * random()));
          lookupTries.delete(reactKey);
          lookupCooldown.set(reactKey, Date.now() + cooldownMs);
          emit('warn', 'react.lookup_cooldown', { key: reactKey, tries, cooldown_ms: cooldownMs });
        } else {
          lookupTries.set(reactKey, tries);
        }
        throw err;
      }
      if (stopped) return;
      lookupTries.delete(reactKey);
      if (!r) {
        notFound.add(reactKey);
        return;
      }
      await deps.store.upsertReacts([recordOf(r)]);
      await refresh();
    });
  }

  return {
    load: () => track(load()),
    refresh: () => track(refresh()),

    sync,

    need(reactKey) {
      void track(load().then(() => {
        if (known.has(reactKey) || notFound.has(reactKey)) return;
        return lookup(reactKey);
      }).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey, error: String(err) })));
    },

    want(reactKey, part, opts) {
      void track(load().then(async () => {
        if (!known.has(reactKey)) {
          if (notFound.has(reactKey)) return;
          await lookup(reactKey);
        }
        let stored = known.get(reactKey);
        const saved = stored?.parts[part];
        if (opts?.missingFile && stored && saved?.localPath !== undefined && !saved.localPath.startsWith('bundled:') && deps.parts) {
          if (await deps.parts.files.has(saved.sha256)) return;
          if (stopped) return;
          // The row says downloaded and the file is gone: forget the path (only at this rev), then download it again.
          if (await deps.store.setReactPart(reactKey, stored.rev, part, null)) {
            emit('info', 'react.part_file_gone', { key: reactKey, rev: stored.rev, part, sha256: saved.sha256.slice(0, 12) });
          }
          await refresh();
          stored = known.get(reactKey);
        }
        if (stored) wantPart(stored, part);
      }).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey, error: String(err) })));
    },

    prefetch(reactKeys) {
      void track(load().then(async () => {
        // A key the page shows and the device does not know: looked up like a `want` would, then its parts are queued.
        const unknown = reactKeys.filter((k) => !known.has(k) && !notFound.has(k));
        await Promise.all(unknown.map(lookup));
        const queued = queueWaves(reactKeys, PREFETCH_WAVES);
        emit('debug', 'react.prefetch', { keys: reactKeys.length, queued });
      }).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { error: String(err) })));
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

    online() {
      if (wentOnline) return;
      wentOnline = true;
      if (preloadOwed === null) return;
      const changed = preloadOwed;
      preloadOwed = null;
      schedulePreload(changed);
    },

    stop() {
      stopped = true;
      if (preloadTimer !== null) clearTimeout(preloadTimer);
      preloadTimer = null;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = null;
      if (windowTimer !== null) clearTimeout(windowTimer);
      windowTimer = null;
      trailing?.done();
      trailing = null;
      queue?.stop();
    },
  };
}

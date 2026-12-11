import type { ReactPartName, ReactPartRef, ReactRecord } from '@shared/domain/chat-domain';
import type { ReactionCache } from './reaction-cache';

// The v1 react catalogue on the device (spec §6.5, ERD `reacts`). The server lists builtins + mine; someone else's custom
// react is looked up by key the first time a message uses it (§8.14). A react's still is downloaded once per rev and
// recorded in `static_path`; until then (NULL) the pill draws a placeholder. A replace (rev + 1, new bytes) clears the
// still and downloads the new one; a delete keeps drawing it on old messages and only hides it in the picker.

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
   * Downloads a custom react's still (`media/<id>`, a PNG) and returns the path it is drawn from. The bytes are checked
   * (a PNG, at most MAX_REACT_STILL_FETCH) so a broken file stays a placeholder instead of a broken image.
   */
  still(react: CatalogueReact): Promise<string>;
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
  store: Pick<ReactionCache, 'reacts' | 'upsertReacts' | 'reactsRev' | 'setReactStill'>;
  /** Downloads a custom react's still and returns its local static path; rejects when it cannot (stays a placeholder). */
  download(react: CatalogueReact): Promise<string>;
  log: { warn(event: string, fields?: object): void };
}

export interface ReactCatalogue {
  /** Reads the stored catalogue (start of a session, before any connection); onReady hears it. */
  load(): Promise<void>;
  /** Reads the stored catalogue again after someone else wrote it (an upload became ready); onReady hears it. */
  refresh(): Promise<void>;
  /** Login / reconnect: the delta since the stored cursor, then every still that is missing. */
  sync(): Promise<void>;
  /** A message uses `reactKey`: look it up when unknown, download its still when missing. */
  need(reactKey: string): void;
  /** Gets the whole stored catalogue (ordered by reactId) after each change; returns the unsubscribe. */
  onReady(cb: (rows: ReactRecord[]) => void): () => void;
  /** The stored catalogue as last read (empty until the first read). */
  rows(): ReactRecord[];
  /** Resolves when every lookup and download started so far has finished (tests, shutdown). */
  settled(): Promise<void>;
}

/** A server row as the device stores it: not downloaded yet (the store keeps an existing still when the bytes match). */
export const recordOf = (r: CatalogueReact): ReactRecord => ({
  reactKey: r.reactKey, reactId: r.reactId, name: r.name, ownerId: r.ownerId, rev: r.rev, deleted: r.deleted,
  renderer: r.renderer, staticPath: null, animationPath: r.animationPath, sha256: r.sha256, parts: r.parts,
});

export function createReactCatalogue(deps: ReactCatalogueDeps): ReactCatalogue {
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

  async function fetchStill(remote: CatalogueReact): Promise<void> {
    // A builtin's still is bundled with the app: nothing to fetch.
    const path = remote.ownerId === null ? remote.staticPath : await deps.download(remote);
    if (await deps.store.setReactStill(remote.reactKey, remote.rev, path)) await refresh();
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

  /** Downloads the still of a stored row that has none, asking the server for its paths when only the row is known. */
  function complete(reactKey: string, remote?: CatalogueReact): Promise<void> {
    return run(reactKey, async () => {
      const r = remote ?? await deps.api.byKey(reactKey);
      if (!r) {
        notFound.add(reactKey);
        return;
      }
      if (!remote) {
        await deps.store.upsertReacts([recordOf(r)]);
        await refresh();
      }
      const stored = known.get(reactKey);
      if (stored && stored.staticPath === null && stored.rev === r.rev) await fetchStill(r);
    });
  }

  return {
    load: () => track(load()),
    refresh: () => track(refresh()),

    async sync() {
      await load();
      const since = await deps.store.reactsRev();
      const others = list.filter((r) => r.ownerId !== null && r.ownerId !== deps.user).slice(0, MAX_SYNC_KEYS).map((r) => r.reactKey);
      const page = await deps.api.list(since, others);
      await deps.store.upsertReacts(page.reacts.map(recordOf), page.rev);
      notFound.clear();
      await refresh();
      const fresh = new Map(page.reacts.map((r) => [r.reactKey, r]));
      await Promise.all(list.filter((r) => r.staticPath === null).map((r) => complete(r.reactKey, fresh.get(r.reactKey))));
    },

    need(reactKey) {
      if (inflight.has(reactKey)) return;
      void track(load().then(() => {
        const stored = known.get(reactKey);
        if (stored?.staticPath != null) return;
        if (!stored && notFound.has(reactKey)) return;
        return complete(reactKey);
      }).catch((err: unknown) => deps.log.warn('chat.react_asset_failed', { reactKey, error: String(err) })));
    },

    onReady(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    rows: () => list,

    async settled() {
      // A job may start another (a lookup, then its download): wait until none is left.
      while (tasks.size > 0) await Promise.all([...tasks].map((t) => t.catch(() => undefined)));
    },
  };
}

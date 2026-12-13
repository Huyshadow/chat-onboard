import { REACT_PARTS_CACHE, reactPartCacheKey } from './react-part-path';

// The web side's one cache of downloaded react parts (Cache Storage, keyed by sha256), shared by the chat Worker that writes
// it and the page that reads it. A cache the browser evicted is just empty: the part queue downloads the part again.

/** The slice of the browser's Cache Storage used here (this module also builds without the DOM lib). */
export interface PartCacheStorage {
  open(name: string): Promise<{ match(key: string): Promise<Response | undefined>; put(key: string, res: Response): Promise<void> }>;
}
type PartCacheHandle = Awaited<ReturnType<PartCacheStorage['open']>>;

export interface ReactPartCache {
  /** The part's bytes as a Blob typed by its stored Content-Type, or undefined when it is not cached. */
  blob(sha256: string): Promise<Blob | undefined>;
  /** Stores the part; a second put of the same sha256 replaces identical bytes, so it is harmless. */
  put(sha256: string, blob: Blob): Promise<void>;
}

export function openReactPartCache(caches: PartCacheStorage): ReactPartCache {
  let opened: Promise<PartCacheHandle> | null = null;
  const cache = (): Promise<PartCacheHandle> => {
    // A failed open is tried again next time rather than kept.
    opened ??= caches.open(REACT_PARTS_CACHE).catch((err: unknown) => {
      opened = null;
      throw err;
    });
    return opened!;
  };
  return {
    async blob(sha256) {
      const hit = await (await cache()).match(reactPartCacheKey(sha256));
      return hit ? hit.blob() : undefined;
    },
    async put(sha256, blob) {
      await (await cache()).put(reactPartCacheKey(sha256), new Response(blob, { headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) } }));
    },
  };
}

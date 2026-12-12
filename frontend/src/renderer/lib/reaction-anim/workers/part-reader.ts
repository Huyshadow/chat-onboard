import { openReactPartCache, type PartCacheStorage } from '@shared/react-part-cache';

// Web: the animation worker reads a downloaded part's JSON itself from the origin's Cache Storage (the chat Worker saved it
// there), so the page neither reads the file nor copies its text into every play message. Undefined without Cache Storage
// (not a secure context): the player then fetches, and the page sends the text as before.

/** The player's `readPart`: a part's JSON by sha256; rejects when the cache does not hold it. */
export function cachePartReader(caches: PartCacheStorage | undefined): ((sha256: string) => Promise<string>) | undefined {
  if (!caches) return undefined;
  const parts = openReactPartCache(caches);
  return async (sha256) => {
    const blob = await parts.blob(sha256);
    if (!blob) throw new Error('react part not cached');
    return blob.text();
  };
}

/** This global's Cache Storage when it has one (a secure context), for `cachePartReader`. */
export const globalCaches = (): PartCacheStorage | undefined => (globalThis.isSecureContext && 'caches' in globalThis ? globalThis.caches : undefined);

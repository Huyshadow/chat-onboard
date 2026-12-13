import { openReactPartCache, type ReactPartCache } from '@shared/react-part-cache';
import type { ReactPartName } from '@shared/domain/chat-domain';
import { reactPartSha } from '@shared/react-part-path';
import type { PageProbe } from '../../ports/page-probe';
import type { ReactPartSource } from '../../ports/react-part-source';
import { createPartSource } from '../part-source';

/**
 * Web: the parts live in the origin's Cache Storage cache `chat-react-parts` (the chat Worker writes it; the page reads the same
 * cache). A part's object URL exists once the page has read it, so `url` answers null until then and `whenUrlReady` tells the
 * pill when it can draw. The Lottie JSON is read straight from the blob and handed to the animation worker as data (the CSP's
 * connect-src stays 'self').
 */
const MAX_TEXTS = 24;

export function createWebPartSource(deps: { caches?: CacheStorage; urls?: Pick<typeof URL, 'createObjectURL'>; probe?: PageProbe; want?: (key: string, part: ReactPartName, missingFile?: boolean) => void; prefetch?: (keys: readonly string[]) => void }): ReactPartSource {
  const urls = deps.urls ?? URL;
  // No Cache Storage (not a secure context): the Worker downloads nothing either, so every part stays missing.
  const cache: Pick<ReactPartCache, 'blob'> = deps.caches ? openReactPartCache(deps.caches) : { blob: async () => undefined };

  const made = new Map<string, string>();
  // A clip's JSON by sha256: a part never changes under its sha256, and every play asks for it again (a Cache Storage read
  // copies the whole body, up to ~1 MB, each time). The last MAX_TEXTS read stay.
  const texts = new Map<string, Promise<string>>();
  const reading = new Map<string, Promise<boolean>>();
  const read = (sha: string): Promise<boolean> => {
    let p = reading.get(sha);
    if (!p) {
      p = cache.blob(sha).then((blob) => {
        if (!blob) return false;
        if (!made.has(sha)) made.set(sha, urls.createObjectURL(blob));
        return true;
      }).catch(() => false);
      reading.set(sha, p);
      // A part not saved yet (or a failed read) is asked again next time.
      void p.then((ok) => { if (!ok) reading.delete(sha); });
    }
    return p;
  };

  return createPartSource({
    url: (localPath) => {
      const sha = reactPartSha(localPath);
      return sha === null ? null : made.get(sha) ?? null;
    },
    text: (localPath) => {
      const sha = reactPartSha(localPath);
      if (sha === null) return Promise.reject(new Error('Invalid react part path'));
      let p = texts.get(sha);
      if (p) {
        // Most recently used last, so the oldest is the one dropped.
        texts.delete(sha);
      } else {
        p = cache.blob(sha).then((blob) => {
          if (!blob) throw new Error('React part not found');
          return blob.text();
        });
        // A part not saved yet (or a failed read) is read again next time.
        p.catch(() => { if (texts.get(sha) === p) texts.delete(sha); });
      }
      texts.set(sha, p);
      if (texts.size > MAX_TEXTS) texts.delete(texts.keys().next().value!);
      return p;
    },
    whenUrlReady: (localPath, cb, gone) => {
      const sha = reactPartSha(localPath);
      let live = true;
      if (sha !== null) void read(sha).then((ok) => { if (!live) return; if (ok) cb(); else gone?.(); });
      return () => { live = false; };
    },
    want: (key, part, missingFile) => (missingFile ? deps.want?.(key, part, true) : deps.want?.(key, part)),
    ...(deps.prefetch && { prefetch: deps.prefetch }),
    // The animation worker opens the same Cache Storage (same origin and secure context as this page).
    workerReads: deps.caches !== undefined,
    ...(deps.probe && { observer: () => deps.probe!.observer() }),
  });
}

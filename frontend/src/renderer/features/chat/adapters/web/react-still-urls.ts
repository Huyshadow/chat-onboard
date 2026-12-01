/**
 * The custom react stills the Worker downloaded, as blob URLs (web). `/api/media` is `no-store`, so drawing a still from
 * it would fetch it a second time; the Worker keeps the bytes and posts them, and the pill (whose `urlFor` is
 * synchronous) reads the URL from here. Dropped when the catalogue no longer names the still (a replace) and on sign-out.
 */
export interface ReactStillUrls {
  /** The blob URL of a still, or null before its bytes arrived. */
  url(mediaId: string): string | null;
  add(mediaId: string, still: Blob): void;
  /** The catalogue as it is now: every other still's URL is revoked. */
  keep(mediaIds: Iterable<string>): void;
  clear(): void;
}

export function createReactStillUrls(urls: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> = URL): ReactStillUrls {
  const made = new Map<string, string>();
  const drop = (mediaId: string) => {
    urls.revokeObjectURL(made.get(mediaId)!);
    made.delete(mediaId);
  };
  return {
    url: (mediaId) => made.get(mediaId) ?? null,
    add(mediaId, still) {
      if (!made.has(mediaId)) made.set(mediaId, urls.createObjectURL(still));
    },
    keep(mediaIds) {
      const wanted = new Set(mediaIds);
      for (const mediaId of [...made.keys()]) if (!wanted.has(mediaId)) drop(mediaId);
    },
    clear() {
      for (const mediaId of [...made.keys()]) drop(mediaId);
    },
  };
}

export const reactStillUrls = createReactStillUrls();

// Where a react part's bytes live on the device (react asset sync). A part is named by its sha256 alone, so every
// path that reaches the filesystem comes from a value that passed this one check, never from a caller's string.

export const REACT_PART_SHA256 = /^[0-9a-f]{64}$/;
/** The largest part the device keeps or serves (the server's react cap). */
export const MAX_REACT_PART_BYTES = 10 * 1024 * 1024;

export const reactPartLocalPath = (sha256: string): string => `r/${sha256}`;

/** `<sha256>` or `r/<sha256>` → the sha256, or null for anything else (case, `..`, extra segments, queries). */
export function reactPartSha(ref: string): string | null {
  const sha = ref.startsWith('r/') ? ref.slice(2) : ref;
  return REACT_PART_SHA256.test(sha) ? sha : null;
}

/** A stored part's `localPath` as the view carries it: a downloaded file (`r/<sha256>`) or one this build bundles (`bundled:<key>/<part>`). */
export const REACT_PART_VIEW_PATH = /^(r\/[0-9a-f]{64}|bundled:[A-Za-z0-9_-]{1,64}\/[a-z]{1,16})$/;

/** The web origin's Cache Storage cache of downloaded parts (the chat Worker writes it, the page reads it). */
export const REACT_PARTS_CACHE = 'chat-react-parts';

/** A part's cache key: a same-origin path no server route answers, named by the sha256 alone (never a token or media id). */
export const reactPartCacheKey = (sha256: string): string => `/react-parts/${sha256}`;

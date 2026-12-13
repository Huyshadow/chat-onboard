import type { ReactPartName } from '@shared/domain/chat-domain';

/**
 * Where the downloaded parts of the react catalogue are read from on this page (react asset sync). The view carries each part as its
 * `localPath`; this turns one into something a pill can draw (an image URL) or a renderer can play (the Lottie JSON text). The page entry
 * makes it (desktop: the `media://r/<sha256>` protocol + the chat process; web: the page's own view of the parts database).
 */
export interface ReactPartSource {
  /** The URL an image part is drawn from, or null while the page cannot name it yet (web: before the part's object URL exists). */
  url(localPath: string): string | null;
  /** A Lottie part's JSON; rejects when it cannot be read. */
  text(localPath: string): Promise<string>;
  /**
   * `cb` once, when `url(localPath)` will answer (web: the part was read from the page's database); `gone` once instead when the saved
   * file is not there (evicted). Returns the cancel. Absent: `url` is always ready.
   */
  whenUrlReady?(localPath: string, cb: () => void, gone?: () => void): () => void;
  /**
   * Web: the animation worker reads a part's JSON itself from Cache Storage, so a renderer that `readsParts` is given the part's
   * `r/<sha256>` and no text (the page reads nothing and copies nothing per play). Absent: the page reads `text` and sends it.
   */
  workerReads?: boolean;
  /**
   * The page wanted `part` of `key` and the device has none: `react.part_missing`, at most once per key and part per session.
   * `missingFile`: the row named a saved file and reading it failed (evicted, deleted); the chat side checks it and downloads it again.
   */
  missing(key: string, part: ReactPartName, opts?: { missingFile?: boolean }): void;
  /** The picker's full panel opened with these reacts: the chat side queues their parts at low priority. Absent: nothing is prefetched. */
  prefetch?(keys: readonly string[]): void;
  /** Asks the chat side for a part ahead of need (a press that may become a long press), at the front; not reported as missing. */
  want?(key: string, part: ReactPartName): void;
}

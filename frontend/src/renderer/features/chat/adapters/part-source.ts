import type { ReactPartName } from '@shared/domain/chat-domain';
import type { ReactObserver } from '@shared/observe/event';
import type { ReactPartSource } from '../ports/react-part-source';

export interface PartSourceDeps {
  /** The URL an image part is drawn from; null while the page cannot name it. */
  url(localPath: string): string | null;
  text(localPath: string): Promise<string>;
  whenUrlReady?(localPath: string, cb: () => void, gone?: () => void): () => void;
  workerReads?: boolean;
  /**
   * The page wants this part now: asks the chat side to download it (desktop: the chat process; web: the Worker). Called on every
   * `missing`, not once: the download queue dedups, and a part that failed for good must be askable again.
   */
  want(key: string, part: ReactPartName, missingFile?: boolean): void;
  /** The picker's full panel opened: asks the chat side to queue these reacts' parts at low priority. */
  prefetch?(keys: readonly string[]): void;
  /** The page's observer (undefined while observing is off). */
  observer?(): ReactObserver | undefined;
  /** Where the debug line goes (default: `console.debug`, one JSON line like the page observer's). */
  debug?(line: string): void;
}

/**
 * The page's `ReactPartSource` (react asset sync). `missing` is the page's `react.part_missing` (debug): the pill or clip wanted a
 * part the device has not downloaded. One line and one observer event per key and part for the life of the page, so a list of
 * pills scrolled in and out of view does not repeat it. Nothing is downloaded until the page asks: every `missing` also calls
 * `want` (no once-only: the chat side dedups, and a part that failed with a 4xx can be asked for again later).
 */
export function createPartSource(deps: PartSourceDeps): ReactPartSource {
  const reported = new Set<string>();
  const debug = deps.debug ?? ((line: string) => console.debug(line));
  return {
    url: deps.url,
    text: deps.text,
    ...(deps.whenUrlReady && { whenUrlReady: deps.whenUrlReady }),
    ...(deps.workerReads && { workerReads: true }),
    ...(deps.prefetch && { prefetch: deps.prefetch }),
    want: (key: string, part: ReactPartName) => deps.want(key, part),
    missing(key: string, part: ReactPartName, opts?: { missingFile?: boolean }) {
      if (opts?.missingFile) deps.want(key, part, true);
      else deps.want(key, part);
      const id = `${key}/${part}${opts?.missingFile ? '/file' : ''}`;
      if (reported.has(id)) return;
      reported.add(id);
      const fields = { key, part, ...(opts?.missingFile && { missing_file: true }) };
      debug(JSON.stringify({ ts: new Date().toISOString(), level: 'debug', event: 'react.part_missing', proc: 'page', ...fields }));
      deps.observer?.()?.emit('react.part_missing', fields);
    },
  };
}

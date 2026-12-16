import type { ReactPartName } from '@shared/domain/chat-domain';
import { bundledSha } from '@shared/bundled-reacts';
import { reactionAsset, type ReactionFile } from './reaction-assets';
import { bundledImageUrl, bundledText } from './bundled-inline';

// Where a react's parts are drawn from: this build's own files (the six bar reacts) or the parts the device downloaded.
// Kept apart from `reaction-assets.ts` (the build-time glob): tests replace that module's `reactionAsset` to choose which files exist.

/** The file a part is in the bundle: the still is `idle.webp` (`idle.svg` wins when a build holds the SVG set), a clip `<part>.json`. */
const bundledFile = (part: ReactPartName): ReactionFile[] => (part === 'idle' ? ['idle.svg', 'idle.webp'] : [`${part}.json`]);

/**
 * A part this build carries: its Vite URL and the sha256 `bundled.json` lists for it. Non-null only for the bar reacts the build
 * bundles (`pnpm assets:reactions`); null for any other key, a part the bundle lacks, or a build with no assets.
 */
export function bundledPart(key: string, part: ReactPartName): { url: string; sha256: string } | null {
  const sha256 = bundledSha(key, part);
  const url = bundledUrl(key, part);
  return sha256 !== null && url !== null ? { url, sha256 } : null;
}

/** The Vite URL of the bundled file of a part, or null (the drawing path needs no hash: the catalogue already compared it). */
export function bundledUrl(key: string, part: ReactPartName): string | null {
  for (const file of bundledFile(part)) {
    // Web: the still's bytes are in the JS (bundled-inline.web.ts), so it draws without a request.
    const url = (part === 'idle' ? bundledImageUrl(key, file) : null) ?? reactionAsset(key, file);
    if (url) return url;
  }
  return null;
}

/** What `partUrl` reads of a catalogue row: the `localPath` of each part on the device. */
export interface PartsView {
  parts?: Partial<Record<ReactPartName, string>> | undefined;
}

/**
 * Where react `key`'s part is drawn from, or null (the pill shows its placeholder, a clip plays nothing). `row` is the key's
 * catalogue row (undefined: the device has none). A stored `bundled:` part is this build's own file; any other `localPath` goes
 * through `urlOf` (desktop `media://r/<sha256>`, web an object URL); a row with no `localPath` for the part is not downloaded yet and
 * gives null, never the bundled file (the server may have replaced it). With no row at all (first launch before the first sync) a
 * bundled part is used as it is.
 */
export function partUrl(
  key: string,
  row: PartsView | undefined,
  part: ReactPartName,
  urlOf: (localPath: string) => string | null,
  bundled: (key: string, part: ReactPartName) => string | null = bundledUrl,
): string | null {
  if (!row) return bundled(key, part);
  const localPath = row.parts?.[part];
  if (localPath === undefined) return null;
  return localPath.startsWith('bundled:') ? bundled(key, part) : urlOf(localPath);
}

/** A bundled clip's JSON when the build carries it inside the JS (web, bundled-inline.web.ts), else null: play it from its URL. */
export function bundledClipText(key: string, part: ReactPartName): string | null {
  return part === 'idle' ? null : bundledText(key, `${part}.json`);
}

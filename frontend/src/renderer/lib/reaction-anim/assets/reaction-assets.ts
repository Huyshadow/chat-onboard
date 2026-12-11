import type { ReactPartName } from '@shared/domain/chat-domain';
import { bundledSha } from '@shared/bundled-reacts';

/**
 * The reaction files on this build: `src/renderer/assets/reactions/<key>/<file>`, filled by
 * `pnpm assets:reactions` and never committed (the Telegram files are stand-ins for the team's own). The folder may
 * be empty or missing (CI, a fresh clone): then every lookup is null and the icons fall back to glyphs.
 *
 * A build holds one of two sets (`import-reaction-assets.mjs --format`): the Lottie set (idle.webp + the JSON clips) or the
 * SVG set (idle.svg only, so nothing animates). The sprite set (renderer benchmark) is the Lottie set plus a baked
 * `<clip>.sprite.webp` + `<clip>.sprite.json` per clip; the glob below leaves the sheets out, and only a REACTION_BENCH=1
 * build bundles them (bench-renderers.ts). The glob is baked in at build time, so changing the set needs a clean build.
 */
export type ReactionFile = 'idle.svg' | 'idle.webp' | 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json';

// The renderer has no vite/client types; this is the one `import.meta.glob` form used here.
declare global {
  interface ImportMeta {
    glob(pattern: string | string[], options: { eager: true; query: '?url&no-inline'; import: 'default' }): Record<string, string>;
  }
}

// `no-inline`: a small idle.webp or idle.svg would otherwise become a data: URL, which the CSP (`img-src 'self'`) refuses.
const urls = new Map<string, string>(
  Object.entries(import.meta.glob(['../../../assets/reactions/*/*', '!../../../assets/reactions/*/*.sprite.*'], { eager: true, query: '?url&no-inline', import: 'default' }))
    .map(([file, url]) => [file.split('/').slice(-2).join('/'), url]),
);

/** The Vite URL of a react's file, or null when this build has none. */
export function reactionAsset(key: string, file: ReactionFile): string | null {
  return urls.get(`${key}/${file}`) ?? null;
}

/** The file a part is in the bundle: the still is `idle.webp` (`idle.svg` in the SVG set), a clip `<part>.json`. */
const bundledFile = (part: ReactPartName): ReactionFile[] => (part === 'idle' ? ['idle.webp', 'idle.svg'] : [`${part}.json`]);

/**
 * A part this build carries: its Vite URL and the sha256 `bundled.json` lists for it. Non-null only for the bar reacts the build
 * bundles (`pnpm assets:reactions`); null for any other key, a part the bundle lacks, or a build with no assets.
 */
export function bundledPart(key: string, part: ReactPartName): { url: string; sha256: string } | null {
  const sha256 = bundledSha(key, part);
  if (sha256 === null) return null;
  for (const file of bundledFile(part)) {
    const url = reactionAsset(key, file);
    if (url) return { url, sha256 };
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
  bundled: typeof bundledPart = bundledPart,
): string | null {
  if (!row) return bundled(key, part)?.url ?? null;
  const localPath = row.parts?.[part];
  if (localPath === undefined) return null;
  return localPath.startsWith('bundled:') ? bundled(key, part)?.url ?? null : urlOf(localPath);
}

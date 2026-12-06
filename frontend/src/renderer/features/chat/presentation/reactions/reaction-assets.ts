/**
 * The reaction files on this build: `src/renderer/assets/reactions/<key>/<file>`, filled by
 * `pnpm assets:reactions` and never committed (the Telegram files are stand-ins for the team's own). The folder may
 * be empty or missing (CI, a fresh clone): then every lookup is null and the icons fall back to glyphs.
 *
 * A build holds one of two sets (`import-reaction-assets.mjs --format`): the Lottie set (idle.webp + the JSON clips) or the
 * SVG set (idle.svg only, so nothing animates). The sprite set (renderer benchmark) is the Lottie set plus a baked
 * `<clip>.sprite.webp` + `<clip>.sprite.json` per clip. The glob below is baked in at build time, so changing the set needs a clean build.
 */
export type ReactionFile = 'idle.svg' | 'idle.webp' | 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json';

// The renderer has no vite/client types; this is the one `import.meta.glob` form used here.
declare global {
  interface ImportMeta {
    glob(pattern: string, options: { eager: true; query: '?url&no-inline'; import: 'default' }): Record<string, string>;
  }
}

// `no-inline`: a small idle.webp or idle.svg would otherwise become a data: URL, which the CSP (`img-src 'self'`) refuses.
const urls = new Map<string, string>(
  Object.entries(import.meta.glob('../../../../assets/reactions/*/*', { eager: true, query: '?url&no-inline', import: 'default' }))
    .map(([file, url]) => [file.split('/').slice(-2).join('/'), url]),
);

/** The Vite URL of a react's file, or null when this build has none. */
/** js-sprite (renderer benchmark): the baked sheet and manifest of a clip, or null when this build has none (format lottie/svg). */
export function reactionSprite(key: string, file: 'hover.json' | 'center.json' | 'around.json' | 'effect.json' | 'activate.json'): { sheet: string; manifest: string } | null {
  const clip = file.slice(0, -'.json'.length);
  const sheet = urls.get(`${key}/${clip}.sprite.webp`);
  const manifest = urls.get(`${key}/${clip}.sprite.json`);
  return sheet && manifest ? { sheet, manifest } : null;
}

export function reactionAsset(key: string, file: ReactionFile): string | null {
  return urls.get(`${key}/${file}`) ?? null;
}

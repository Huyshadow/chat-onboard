import type { ReactPartName } from './domain/chat-domain';

// What this build bundles of the react catalogue: `src/renderer/assets/reactions/bundled.json` = { "<key>": { "<part>": "<sha256>" } },
// written by `pnpm assets:reactions` for the six bar reacts (gitignored with the folder). Read at build time; a build without the file
// (CI, a fresh clone) has an empty manifest and nothing is bundled.

declare global {
  interface ImportMeta {
    glob(pattern: string, options: { eager: true; import: 'default' }): Record<string, unknown>;
  }
}

type Manifest = Record<string, Record<string, string>>;

const manifest: Manifest = Object.values(import.meta.glob('../renderer/assets/reactions/bundled.json', { eager: true, import: 'default' }))[0] as Manifest | undefined ?? {};

/** The sha256 of the part this build bundles for `reactKey`, or null (not a bar react, or no assets in this build). */
export function bundledSha(reactKey: string, part: ReactPartName): string | null {
  const sha = Object.hasOwn(manifest, reactKey) ? manifest[reactKey]?.[part] : undefined;
  return typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha) ? sha : null;
}

import type { ReactionFile } from './reaction-assets';

// The web build's bundled-inline.ts: the six bar reacts' files are in the JS, so they are there whenever the page is, like
// the desktop's files on disk. The still and `hover` (the bar's opening play) are in the page's own chunk; the press clips
// (center, around, activate, effect: ~6 MB of JSON) are one more chunk, asked for as this module loads, so the first paint
// does not wait for them. A clip asked for before that chunk is in plays from the build's URL, as before.

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], options: { eager: true; query: '?raw' | '?inline'; import: 'default' }): Record<string, string>;
  }
}

const byKeyFile = (files: Record<string, string>) => new Map(Object.entries(files).map(([file, value]) => [file.split('/').slice(-2).join('/'), value]));

const texts = byKeyFile(import.meta.glob('../../../assets/reactions/*/hover.json', { eager: true, query: '?raw', import: 'default' }));
void import('./bundled-clips.web').then(({ clips }) => { for (const [file, text] of byKeyFile(clips)) texts.set(file, text); }, () => undefined);

// `?inline` is a data: URL, which the CSP's img-src refuses; the same bytes as a blob: URL are allowed.
function blobUrlOf(dataUrl: string): string | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  const [, type, base64, body] = match;
  const bytes = base64 ? Uint8Array.from(atob(body!), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(body!));
  return URL.createObjectURL(new Blob([bytes], { type }));
}
const images = byKeyFile(import.meta.glob(['../../../assets/reactions/*/idle.webp', '../../../assets/reactions/*/idle.svg'], { eager: true, query: '?inline', import: 'default' }));
const imageUrls = new Map<string, string | null>();

export function bundledText(key: string, file: ReactionFile): string | null {
  return texts.get(`${key}/${file}`) ?? null;
}

export function bundledImageUrl(key: string, file: ReactionFile): string | null {
  const name = `${key}/${file}`;
  if (!imageUrls.has(name)) {
    const data = images.get(name);
    imageUrls.set(name, data === undefined ? null : blobUrlOf(data));
  }
  return imageUrls.get(name) ?? null;
}

import type { ReactionFile } from './reaction-assets';

/**
 * The bundled reacts' files carried inside the JS. Only the web build has them (bundled-inline.web.ts, aliased in
 * vite.browser.config.ts): there "bundled" would otherwise mean a separate file on the server, fetched on first use. The
 * desktop's bundled files are already on disk, so here nothing is inlined and every lookup is null (the URL is used).
 */
export function bundledText(_key: string, _file: ReactionFile): string | null {
  return null;
}

/** A bundled still as a `blob:` URL made from the inlined bytes, or null (use the build's URL). */
export function bundledImageUrl(_key: string, _file: ReactionFile): string | null {
  return null;
}

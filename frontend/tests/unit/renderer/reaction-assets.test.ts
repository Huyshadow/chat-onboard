import { describe, expect, it } from 'vitest';
import { bundledPart, partUrl } from '../../../src/renderer/lib/reaction-anim/assets/reaction-assets';
import { bundledSha } from '../../../src/shared/bundled-reacts';
import { reactViewOf } from '../../../src/shared/domain/chat-domain';

const SHA = 'a'.repeat(64);
const MEDIA = (lp: string) => `media://${lp}`;
// The bundle of a build: only the bar react `like` has its still.
const bundle: typeof bundledPart = (key, part) => (key === 'like' && part === 'idle' ? { url: '/assets/like/idle.webp', sha256: SHA } : null);

describe('partUrl (react asset sync: what a pill draws a part from)', () => {
  it('bundled before first sync: with no catalogue row a bar react draws from the bundle, any other key gets the placeholder (null)', () => {
    expect(partUrl('like', undefined, 'idle', MEDIA, bundle)).toBe('/assets/like/idle.webp');
    expect(partUrl('fire', undefined, 'idle', MEDIA, bundle)).toBeNull();
    expect(partUrl('like', undefined, 'hover', MEDIA, bundle)).toBeNull(); // the bundle lacks this clip
  });

  it('a bundled: localPath is the bundle\'s URL', () => {
    expect(partUrl('like', { parts: { idle: 'bundled:like/idle' } }, 'idle', MEDIA, bundle)).toBe('/assets/like/idle.webp');
    expect(partUrl('like', { parts: { idle: 'bundled:like/idle' } }, 'hover', MEDIA, bundle)).toBeNull(); // no localPath for hover
  });

  it('a downloaded part goes through urlOf', () => {
    expect(partUrl('fire', { parts: { idle: `r/${SHA}` } }, 'idle', MEDIA, bundle)).toBe(`media://r/${SHA}`);
  });

  it('server replace beats bundled: a row whose part has no localPath yet is the placeholder, never the bundled URL', () => {
    expect(partUrl('like', { parts: {} }, 'idle', MEDIA, bundle)).toBeNull();
    expect(partUrl('like', undefined, 'idle', MEDIA, bundle)).not.toBeNull(); // (no row at all is the other case)
  });
});

describe('bundledPart on this build', () => {
  it('is null for a key that is not a bar react, and agrees with the manifest for one that is', () => {
    expect(bundledPart('fire', 'idle')).toBeNull();
    const like = bundledPart('like', 'idle');
    // With the generated assets present (`pnpm assets:reactions`) it is the manifest's hash; without them (CI) it is null.
    expect(like === null || like.sha256 === bundledSha('like', 'idle')).toBe(true);
  });
});

describe('reactViewOf (what the view carries of the stored parts)', () => {
  it('lists the localPath of each downloaded part and leaves out the others', () => {
    const view = reactViewOf({
      reactKey: 'like', reactId: 'id', name: 'like', ownerId: null, rev: 1, deleted: false, renderer: 'lottie', staticPath: null, animationPath: null, sha256: SHA,
      parts: { idle: { mediaId: 'm1', sha256: SHA, bytes: 1, localPath: 'bundled:like/idle' }, hover: { mediaId: 'm2', sha256: SHA, bytes: 1 }, center: { mediaId: 'm3', sha256: SHA, bytes: 1, localPath: `r/${SHA}` } },
    });
    expect(view.parts).toEqual({ idle: 'bundled:like/idle', center: `r/${SHA}` });
  });
});

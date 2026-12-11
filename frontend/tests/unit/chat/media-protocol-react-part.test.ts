// react asset sync, Task 6: media://r/<sha256> serves a saved react part, and nothing else under that host.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesktopReactParts, readReactPart } from '../../../src/chat/adapters/media/desktop-react-parts';
import { reactPartShaFromUrl, serveMedia } from '../../../src/main/adapters/media/media-protocol';
import { createLogger } from '../../../src/platform/logger';

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const SHA = createHash('sha256').update(png).digest('hex');
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

async function serve(url: string, method = 'GET') {
  const dir = mkdtempSync(path.join(tmpdir(), 'react-r-'));
  roots.push(dir);
  await createDesktopReactParts({ dir }).save(SHA, png);
  const resolve = vi.fn(async () => null);
  const resolveReactPart = vi.fn((sha: string) => readReactPart(dir, sha));
  const res = await serveMedia({ log: createLogger([]), resolve, resolveReactPart }, new Request(url, { method }));
  return { res, resolve, resolveReactPart };
}

describe('media://r (react parts)', () => {
  it('serves a saved part with its type, immutable caching and nosniff', async () => {
    const { res, resolve } = await serve(`media://r/${SHA}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toContain('immutable');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('a part this device does not have is 404, and HEAD carries no body', async () => {
    const absent = 'b'.repeat(64);
    expect((await serve(`media://r/${absent}`)).res.status).toBe(404);
    const head = await serve(`media://r/${SHA}`, 'HEAD');
    expect(head.res.status).toBe(200);
    expect(await head.res.text()).toBe('');
  });

  it.each([
    ['uppercase', `media://r/${SHA.toUpperCase()}`],
    // The URL parser resolves a literal `..` before we see it (media://r/../<sha> is media://r/<sha>, which is valid); what is left must still fail.
    ['dot-dot to elsewhere', 'media://r/../etc/passwd'],
    ['dot-dot after the hash', `media://r/${SHA}/..`],
    ['encoded dot-dot', `media://r/%2e%2e%2f${SHA}`],
    ['dot-dot to a media id', 'media://r/..%2F..%2Fetc%2Fpasswd'],
    ['extra segment', `media://r/${SHA}/x`],
    ['two segments', `media://r/x/${SHA}`],
    ['short', `media://r/${SHA.slice(1)}`],
    ['a query', `media://r/${SHA}?x=1`],
    ['empty', 'media://r/'],
    ['a media id', 'media://r/3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f'],
  ])('%s is 404 and never reaches the filesystem', async (_name, url) => {
    const { res, resolveReactPart } = await serve(url);
    expect(res.status).toBe(404);
    expect(resolveReactPart).not.toHaveBeenCalled();
  });

  it('only GET and HEAD', async () => {
    expect((await serve(`media://r/${SHA}`, 'POST')).res.status).toBe(405);
  });

  it('reactPartShaFromUrl accepts only the lowercase hash under host r', () => {
    expect(reactPartShaFromUrl(`media://r/${SHA}`)).toBe(SHA);
    expect(reactPartShaFromUrl(`media://m/${SHA}`)).toBeNull();
    expect(reactPartShaFromUrl(`http://r/${SHA}`)).toBeNull();
    expect(reactPartShaFromUrl('not a url')).toBeNull();
  });
});

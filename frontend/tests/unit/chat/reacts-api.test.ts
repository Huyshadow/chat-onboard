import { describe, expect, it } from 'vitest';
import { createReactsClient, ReactsError } from '../../../src/chat/adapters/server/reacts-api';

// GET /reacts: the catalogue page with each react's `parts` (react asset sync, Task 3 wire).

const wireReact = (parts: unknown) => ({
  react_key: 'like', react_id: '00000000-0000-7000-8000-000000000001', name: 'Like', owner_id: null, rev: 2, deleted: false,
  renderer: 'lottie', static_path: 'reacts/like/idle.png', animation_path: null, sha256: 'c'.repeat(64), parts,
});
const apiFor = (body: unknown) => {
  const fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof globalThis.fetch;
  return createReactsClient({ base: 'http://core', user: 'bob', device: 'pc', fetch, token: async () => 'tok' });
};
const page = (parts: unknown) => ({ reacts: [wireReact(parts)], rev: 2 });
const sha = 'd'.repeat(64);

describe('createReactsClient parts', () => {
  it('parses the wire parts into CatalogueReact.parts', async () => {
    const out = await apiFor(page({ idle: { media_id: 'm1', sha256: sha, bytes: 1234 }, effect: { media_id: 'm2', sha256: sha, bytes: 9 } })).list(0);
    expect(out.reacts[0]?.parts).toEqual({ idle: { mediaId: 'm1', sha256: sha, bytes: 1234 }, effect: { mediaId: 'm2', sha256: sha, bytes: 9 } });
  });

  it('an empty object is no parts', async () => {
    expect((await apiFor(page({})).list(0)).reacts[0]?.parts).toEqual({});
  });

  it.each([
    ['an unknown part name', { sparkle: { media_id: 'm1', sha256: sha, bytes: 1 } }],
    ['a sha256 that is not 64 lowercase hex', { idle: { media_id: 'm1', sha256: 'XYZ', bytes: 1 } }],
    ['a sha256 of 63 hex', { idle: { media_id: 'm1', sha256: 'a'.repeat(63), bytes: 1 } }],
    ['parts missing', undefined],
  ])('%s is unavailable', async (_name, parts) => {
    const err = await apiFor(page(parts)).list(0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReactsError);
    expect((err as ReactsError).kind).toBe('unavailable');
  });
});

describe('createReactsClient part()', () => {
  const body = new Uint8Array([1, 2, 3, 4, 5]);
  const clientFor = (res: () => Response) => {
    const urls: string[] = [];
    const fetch = (async (url: string) => { urls.push(url); return res(); }) as unknown as typeof globalThis.fetch;
    return { urls, api: createReactsClient({ base: 'http://core', user: 'bob', device: 'pc', fetch, token: async () => 'tok' }) };
  };

  it('GETs /media/<id> and returns the bytes', async () => {
    const { urls, api } = clientFor(() => new Response(body, { status: 200 }));
    expect(await api.part('3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f', 10)).toEqual(body);
    expect(urls).toEqual(['http://core/media/3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f']);
  });

  it('a body longer than maxBytes is unavailable; the cap itself is 10 MB', async () => {
    const { api } = clientFor(() => new Response(body, { status: 200 }));
    expect(await api.part('m1', 5)).toEqual(body);
    await expect(api.part('m1', 4)).rejects.toMatchObject({ kind: 'unavailable' });
    const big = clientFor(() => new Response(new Uint8Array(10 * 1024 * 1024 + 1), { status: 200 }));
    await expect(big.api.part('m1', Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('maps a 404 to not_found and a 503 to a retryable unavailable', async () => {
    await expect(clientFor(() => new Response(null, { status: 404 })).api.part('m1', 9)).rejects.toMatchObject({ kind: 'not_found' });
    await expect(clientFor(() => new Response(null, { status: 503 })).api.part('m1', 9)).rejects.toMatchObject({ kind: 'unavailable', retryable: true });
  });

  it('a 429 or 503 carries its Retry-After (seconds or an HTTP date) as retryAfterMs, at most 10 min', async () => {
    const after = (status: number, value?: string) => clientFor(() => new Response(null, { status, ...(value !== undefined && { headers: { 'Retry-After': value } }) })).api.part('m1', 9);
    await expect(after(429, '30')).rejects.toMatchObject({ kind: 'unavailable', retryable: true, retryAfterMs: 30_000 });
    await expect(after(503, '0')).rejects.toMatchObject({ retryAfterMs: 0 });
    await expect(after(503, '86400')).rejects.toMatchObject({ retryAfterMs: 600_000 });
    const date = await after(503, new Date(Date.now() + 45_000).toUTCString()).then(() => { throw new Error('resolved'); }, (e: ReactsError) => e);
    expect(date.retryAfterMs).toBeGreaterThan(40_000);
    expect(date.retryAfterMs).toBeLessThanOrEqual(45_000);
    // Absent, unreadable, or on another status: none.
    const refusal = (p: Promise<Uint8Array>) => p.then(() => { throw new Error('resolved'); }, (x: ReactsError) => x);
    for (const e of [await refusal(after(429)), await refusal(after(503, 'soon')), await refusal(after(404, '30'))]) {
      expect(e.retryAfterMs).toBeUndefined();
    }
  });

  it('the session signal aborts a request in flight (sign-out)', async () => {
    const session = new AbortController();
    let seen: AbortSignal | undefined;
    const fetch = ((_url: string, init: RequestInit) => {
      seen = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }));
    }) as unknown as typeof globalThis.fetch;
    const api = createReactsClient({ base: 'http://core', user: 'bob', device: 'pc', fetch, token: async () => 'tok', signal: session.signal });
    const pending = api.part('m1', 9);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen?.aborted).toBe(false);
    session.abort();
    await expect(pending).rejects.toBeInstanceOf(ReactsError);
    expect(seen?.aborted).toBe(true);
  });

  it('refuses a media id that is not a plain id before any request', async () => {
    const { urls, api } = clientFor(() => new Response(body));
    for (const id of ['../x', 'a/b', 'a?b', '']) await expect(api.part(id, 9)).rejects.toMatchObject({ kind: 'bad_request' });
    expect(urls).toEqual([]);
  });
});

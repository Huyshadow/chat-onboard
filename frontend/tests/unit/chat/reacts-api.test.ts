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

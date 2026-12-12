// react asset sync, Task 6: the web part store (the origin's Cache Storage, keyed by sha256).
import { describe, expect, it, vi } from 'vitest';
import { createWebReactParts } from '../../../src/chat/browser-runtime/react-parts-web';
import { REACT_PARTS_CACHE } from '../../../src/shared/react-part-path';
import { fakeCaches } from '../../helpers/fake-caches';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const bytes = new TextEncoder().encode('{"v":"5","fr":60,"ip":0,"op":9}');
const SHA = bytesToHex(sha256(bytes));
const fakeUrls = () => {
  let n = 0;
  return { createObjectURL: vi.fn(() => `blob:test/${++n}`) };
};

describe('web react part store', () => {
  it('save, has and text round trip', async () => {
    const parts = createWebReactParts({ caches: fakeCaches().caches, urls: fakeUrls() });
    expect(await parts.has(SHA)).toBe(false);
    const localPath = await parts.save(SHA, bytes);
    expect(localPath).toBe(`r/${SHA}`);
    expect(await parts.has(SHA)).toBe(true);
    expect(await parts.text(localPath)).toBe(new TextDecoder().decode(bytes));
  });

  it('url is made once per sha256 and stays the same', async () => {
    const urls = fakeUrls();
    const parts = createWebReactParts({ caches: fakeCaches().caches, urls });
    const path = await parts.save(SHA, bytes);
    const first = parts.url(path);
    await parts.save(SHA, bytes);
    await parts.has(SHA);
    expect(parts.url(path)).toBe(first);
    expect(urls.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('a part saved in an earlier page life is found, and its url made, by has()', async () => {
    const { caches } = fakeCaches();
    await createWebReactParts({ caches, urls: fakeUrls() }).save(SHA, bytes);
    const later = createWebReactParts({ caches, urls: fakeUrls() });
    expect(() => later.url(`r/${SHA}`)).toThrow();
    expect(await later.has(SHA)).toBe(true);
    expect(later.url(`r/${SHA}`)).toMatch(/^blob:/);
  });

  it('lives in its own cache under a key named by the sha256 alone', async () => {
    const fake = fakeCaches();
    await createWebReactParts({ caches: fake.caches, urls: fakeUrls() }).save(SHA, bytes);
    expect(fake.names()).toEqual([REACT_PARTS_CACHE]);
    expect(fake.keys(REACT_PARTS_CACHE)).toEqual([`/react-parts/${SHA}`]);
  });

  it('keeps the part type, so a still reads back as an image', async () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3);
    const sha = bytesToHex(sha256(png));
    const { caches } = fakeCaches();
    await createWebReactParts({ caches, urls: fakeUrls() }).save(sha, png);
    const blobs: Blob[] = [];
    const later = createWebReactParts({ caches, urls: { createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:x'; } } });
    expect(await later.has(sha)).toBe(true);
    expect(blobs[0]!.type).toBe('image/png');
    expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(png);
  });

  it('refuses a name that is not a sha256 and reports a missing part', async () => {
    const parts = createWebReactParts({ caches: fakeCaches().caches, urls: fakeUrls() });
    await expect(parts.save('../x', bytes)).rejects.toThrow();
    expect(await parts.has(SHA.toUpperCase())).toBe(false);
    await expect(parts.text(`r/${SHA}`)).rejects.toThrow();
    await expect(parts.text('r/..')).rejects.toThrow();
    expect(() => parts.url('r/..')).toThrow();
  });

  it('logs a failed write at warn with the first 12 of the sha256 and rethrows', async () => {
    const warn = vi.fn();
    const caches = { open: () => Promise.reject(new Error('denied')) } as unknown as CacheStorage;
    const parts = createWebReactParts({ caches, urls: fakeUrls(), log: { warn } });
    await expect(parts.save(SHA, bytes)).rejects.toThrow('denied');
    expect(warn).toHaveBeenCalledWith('react.part_write_failed', expect.objectContaining({ sha256: SHA.slice(0, 12), bytes: bytes.byteLength }));
  });

  it('emits react.part_write_failed to the observer with a stack_hash and no error text', async () => {
    const events: { event: string; [k: string]: unknown }[] = [];
    const caches = { open: () => Promise.reject(new Error('denied')) } as unknown as CacheStorage;
    const parts = createWebReactParts({ caches, urls: fakeUrls(), observe: { emit: (event, fields) => events.push({ event, ...fields }) } });
    await expect(parts.save(SHA, bytes)).rejects.toThrow('denied');
    expect(events).toEqual([{ event: 'react.part_write_failed', sha256: SHA.slice(0, 12), bytes: bytes.byteLength, stack_hash: expect.stringMatching(/^[0-9a-f]+$/) }]);
    expect(JSON.stringify(events)).not.toContain('denied');
  });
});

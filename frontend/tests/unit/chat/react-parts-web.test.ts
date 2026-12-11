// react asset sync, Task 6: the web part store (its own IndexedDB database, keyed by sha256).
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createWebReactParts, REACT_PARTS_DB, REACT_PARTS_STORE } from '../../../src/chat/browser-runtime/react-parts-web';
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
    const parts = createWebReactParts({ idb: new IDBFactory(), urls: fakeUrls() });
    expect(await parts.has(SHA)).toBe(false);
    const localPath = await parts.save(SHA, bytes);
    expect(localPath).toBe(`r/${SHA}`);
    expect(await parts.has(SHA)).toBe(true);
    expect(await parts.text(localPath)).toBe(new TextDecoder().decode(bytes));
  });

  it('url is made once per sha256 and stays the same', async () => {
    const urls = fakeUrls();
    const parts = createWebReactParts({ idb: new IDBFactory(), urls });
    const path = await parts.save(SHA, bytes);
    const first = parts.url(path);
    await parts.save(SHA, bytes);
    await parts.has(SHA);
    expect(parts.url(path)).toBe(first);
    expect(urls.createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('a part saved in an earlier page life is found, and its url made, by has()', async () => {
    const idb = new IDBFactory();
    await createWebReactParts({ idb, urls: fakeUrls() }).save(SHA, bytes);
    const later = createWebReactParts({ idb, urls: fakeUrls() });
    expect(() => later.url(`r/${SHA}`)).toThrow();
    expect(await later.has(SHA)).toBe(true);
    expect(later.url(`r/${SHA}`)).toMatch(/^blob:/);
  });

  it('lives in its own database, so the chat database version is untouched', async () => {
    const idb = new IDBFactory();
    await createWebReactParts({ idb, urls: fakeUrls() }).save(SHA, bytes);
    const names = (await idb.databases()).map((d) => d.name);
    expect(names).toEqual([REACT_PARTS_DB]);
    const open = idb.open(REACT_PARTS_DB);
    const db = await new Promise<IDBDatabase>((resolve) => { open.onsuccess = () => resolve(open.result); });
    expect([...db.objectStoreNames]).toEqual([REACT_PARTS_STORE]);
    db.close();
  });

  it('refuses a name that is not a sha256 and reports a missing part', async () => {
    const parts = createWebReactParts({ idb: new IDBFactory(), urls: fakeUrls() });
    await expect(parts.save('../x', bytes)).rejects.toThrow();
    expect(await parts.has(SHA.toUpperCase())).toBe(false);
    await expect(parts.text(`r/${SHA}`)).rejects.toThrow();
    await expect(parts.text('r/..')).rejects.toThrow();
    expect(() => parts.url('r/..')).toThrow();
  });

  it('logs a failed write at warn with the first 12 of the sha256 and rethrows', async () => {
    const warn = vi.fn();
    const idb = new IDBFactory();
    idb.open = () => { throw new Error('denied'); };
    const parts = createWebReactParts({ idb, urls: fakeUrls(), log: { warn } });
    await expect(parts.save(SHA, bytes)).rejects.toThrow('denied');
    expect(warn).toHaveBeenCalledWith('react.part_write_failed', expect.objectContaining({ sha256: SHA.slice(0, 12), bytes: bytes.byteLength }));
  });

  it('emits react.part_write_failed to the observer with a stack_hash and no error text', async () => {
    const events: { event: string; [k: string]: unknown }[] = [];
    const idb = new IDBFactory();
    idb.open = () => { throw new Error('denied'); };
    const parts = createWebReactParts({ idb, urls: fakeUrls(), observe: { emit: (event, fields) => events.push({ event, ...fields }) } });
    await expect(parts.save(SHA, bytes)).rejects.toThrow('denied');
    expect(events).toEqual([{ event: 'react.part_write_failed', sha256: SHA.slice(0, 12), bytes: bytes.byteLength, stack_hash: expect.stringMatching(/^[0-9a-f]+$/) }]);
    expect(JSON.stringify(events)).not.toContain('denied');
  });
});

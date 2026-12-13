// react asset sync, Task 9: the page's source of downloaded react parts (desktop and web) and its react.part_missing event.
import { describe, expect, it, vi } from 'vitest';
import { createWebReactParts } from '../../src/chat/browser-runtime/react-parts-web';
import { createDesktopPartSource } from '../../src/renderer/features/chat/adapters/desktop/desktop-part-source';
import { createPartSource } from '../../src/renderer/features/chat/adapters/part-source';
import { createWebPartSource } from '../../src/renderer/features/chat/adapters/web/web-part-source';
import type { ReactObserver } from '../../src/shared/observe/event';
import { fakeCaches } from '../helpers/fake-caches';

const SHA = '12'.repeat(32);
const idle = { url: () => null, text: async () => '', want: () => undefined };

describe('react.part_missing', () => {
  it('is one debug line and one observer event per key and part, then silent', () => {
    const lines: string[] = [];
    const events: { event: string; [k: string]: unknown }[] = [];
    const observer: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
    const source = createPartSource({ ...idle, debug: (l) => lines.push(l), observer: () => observer });
    source.missing('fire', 'idle');
    source.missing('fire', 'idle');
    source.missing('fire', 'hover');
    expect(events).toEqual([{ event: 'react.part_missing', key: 'fire', part: 'idle' }, { event: 'react.part_missing', key: 'fire', part: 'hover' }]);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'debug', event: 'react.part_missing', key: 'fire', part: 'idle' });
  });

  it('works with observing off (no observer)', () => {
    const lines: string[] = [];
    const source = createPartSource({ ...idle, debug: (l) => lines.push(l) });
    expect(() => source.missing('fire', 'idle')).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});

describe('a miss asks the chat side for the part', () => {
  it('calls want on every miss (the line and the event stay once per key and part), so a part that failed can be asked for again', () => {
    const want = vi.fn();
    const events: unknown[] = [];
    const source = createPartSource({ ...idle, want, debug: () => undefined, observer: () => ({ emit: (e) => events.push(e) }) });
    source.missing('fire', 'hover');
    source.missing('fire', 'hover');
    source.missing('fire', 'idle');
    expect(want.mock.calls).toEqual([['fire', 'hover'], ['fire', 'hover'], ['fire', 'idle']]);
    expect(events).toHaveLength(2);
  });

  it('desktop: wantReactPart over the chat port, fire and forget (a refusal or a rejection is swallowed)', async () => {
    const wantReactPart = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { accepted: true } })
      .mockRejectedValueOnce(new Error('port closed'));
    const source = createDesktopPartSource({ reactPartText: vi.fn(), wantReactPart } as never);
    source.missing('fire', 'hover');
    expect(wantReactPart).toHaveBeenCalledWith({ key: 'fire', part: 'hover' });
    expect(() => source.missing('fire', 'hover')).not.toThrow();
    await Promise.resolve();
    expect(wantReactPart).toHaveBeenCalledTimes(2);
  });

  it('desktop: prefetch over the chat port, fire and forget (a rejection is swallowed)', async () => {
    const prefetchReactParts = vi.fn().mockRejectedValueOnce(new Error('port closed'));
    const source = createDesktopPartSource({ reactPartText: vi.fn(), wantReactPart: vi.fn(), prefetchReactParts });
    expect(() => source.prefetch?.(['fire', 'whale'])).not.toThrow();
    await Promise.resolve();
    expect(prefetchReactParts).toHaveBeenCalledWith({ keys: ['fire', 'whale'] });
  });

  it('web: prefetch goes through the given hook; without one the source has none', () => {
    const prefetch = vi.fn();
    createWebPartSource({ caches: fakeCaches().caches, prefetch }).prefetch?.(['fire']);
    expect(prefetch).toHaveBeenCalledWith(['fire']);
    expect(createWebPartSource({}).prefetch).toBeUndefined();
  });

  it('a missing file goes to want with missingFile', () => {
    const want = vi.fn();
    createWebPartSource({ caches: fakeCaches().caches, want }).missing('fire', 'idle', { missingFile: true });
    expect(want).toHaveBeenCalledWith('fire', 'idle', true);
    const wantReactPart = vi.fn().mockResolvedValue({ ok: true, data: { accepted: true } });
    createDesktopPartSource({ reactPartText: vi.fn(), wantReactPart, prefetchReactParts: vi.fn() }).missing('fire', 'idle', { missingFile: true });
    expect(wantReactPart).toHaveBeenCalledWith({ key: 'fire', part: 'idle', missingFile: true });
  });

  it('web: the page tells the worker through the given want; without one a miss is only reported', () => {
    const want = vi.fn();
    const source = createWebPartSource({ caches: fakeCaches().caches, want });
    source.missing('fire', 'around');
    expect(want).toHaveBeenCalledWith('fire', 'around');
    expect(() => createWebPartSource({}).missing('fire', 'around')).not.toThrow();
  });
});

describe('desktop part source', () => {
  it('names a part by the media://r/<sha256> protocol and rejects a path that is not one', () => {
    const source = createDesktopPartSource({ reactPartText: vi.fn(), wantReactPart: vi.fn(), prefetchReactParts: vi.fn() });
    expect(source.url(`r/${SHA}`)).toBe(`media://r/${SHA}`);
    expect(source.url('r/../x')).toBeNull();
    expect(source.url('bundled:like/idle')).toBeNull();
  });

  it('reads a clip\'s JSON through the chat IPC, and rejects on a refusal', async () => {
    const reactPartText = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { text: '{"v":"5"}' } })
      .mockResolvedValueOnce({ ok: false, error: { code: 'E_NOT_FOUND' } });
    const source = createDesktopPartSource({ reactPartText } as never);
    await expect(source.text(`r/${SHA}`)).resolves.toBe('{"v":"5"}');
    expect(reactPartText).toHaveBeenCalledWith({ localPath: `r/${SHA}` });
    await expect(source.text(`r/${SHA}`)).rejects.toThrow('E_NOT_FOUND');
  });
});

describe('web part source', () => {
  const bytes = new TextEncoder().encode('{"v":"5","fr":60,"ip":0,"op":9}');
  it('answers null until the page has read the part, then the object URL; text comes straight from the cache', async () => {
    const { caches } = fakeCaches();
    // The chat Worker's store saves the part into the shared cache; the page's source reads it.
    const worker = createWebReactParts({ caches, urls: { createObjectURL: () => 'blob:worker' } });
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { bytesToHex } = await import('@noble/hashes/utils.js');
    const sha = bytesToHex(sha256(bytes));
    const localPath = await worker.save(sha, bytes);

    const page = createWebPartSource({ caches, urls: { createObjectURL: () => 'blob:page' } });
    expect(page.url(localPath)).toBeNull();
    const ready = vi.fn();
    page.whenUrlReady!(localPath, ready);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    expect(page.url(localPath)).toBe('blob:page');
    await expect(page.text(localPath)).resolves.toBe(new TextDecoder().decode(bytes));
  });

  it('a part that is not in the cache never becomes ready (it is reported gone), and its text rejects', async () => {
    const page = createWebPartSource({ caches: fakeCaches().caches, urls: { createObjectURL: () => 'blob:page' } });
    const ready = vi.fn();
    const gone = vi.fn();
    page.whenUrlReady!(`r/${SHA}`, ready, gone);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
    await expect(page.text(`r/${SHA}`)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(ready).not.toHaveBeenCalled();
    expect(page.url(`r/${SHA}`)).toBeNull();
    expect(page.url('r/not-a-sha')).toBeNull();
  });

  it('reads a clip\'s JSON from the cache once, then answers it from memory', async () => {
    const { caches } = fakeCaches();
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { bytesToHex } = await import('@noble/hashes/utils.js');
    const localPath = await createWebReactParts({ caches, urls: { createObjectURL: () => 'blob:worker' } }).save(bytesToHex(sha256(bytes)), bytes);
    let matches = 0;
    const counted = {
      open: async (name: string) => {
        const c = await caches.open(name);
        return { match: (key: string) => { matches++; return c.match(key); }, put: c.put.bind(c) };
      },
    } as unknown as CacheStorage;
    const page = createWebPartSource({ caches: counted, urls: { createObjectURL: () => 'blob:page' } });
    const reads: string[] = [];
    for (let i = 0; i < 5; i++) reads.push(await page.text(localPath));
    expect(new Set(reads)).toEqual(new Set([new TextDecoder().decode(bytes)]));
    expect(matches).toBe(1);
  });

  it('a missing clip is read again next time, not remembered as missing', async () => {
    const { caches } = fakeCaches();
    const page = createWebPartSource({ caches, urls: { createObjectURL: () => 'blob:page' } });
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { bytesToHex } = await import('@noble/hashes/utils.js');
    const sha = bytesToHex(sha256(bytes));
    await expect(page.text(`r/${sha}`)).rejects.toThrow();
    await createWebReactParts({ caches, urls: { createObjectURL: () => 'blob:worker' } }).save(sha, bytes);
    await expect(page.text(`r/${sha}`)).resolves.toBe(new TextDecoder().decode(bytes));
  });

  it('says the animation worker reads parts itself only when there is Cache Storage', () => {
    expect(createWebPartSource({ caches: fakeCaches().caches }).workerReads).toBe(true);
    expect(createWebPartSource({}).workerReads).toBeUndefined();
  });

  it('without Cache Storage (not a secure context) no part becomes ready', async () => {
    const page = createWebPartSource({ urls: { createObjectURL: () => 'blob:page' } });
    const ready = vi.fn();
    page.whenUrlReady!(`r/${SHA}`, ready);
    await expect(page.text(`r/${SHA}`)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(ready).not.toHaveBeenCalled();
  });
});

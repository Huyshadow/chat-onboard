// react asset sync, Task 6: the desktop part files (userData/reacts/<sha256>).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesktopReactParts, readReactPart, reactPartsDir } from '../../../src/chat/adapters/media/desktop-react-parts';
import { makeReactPartTextHandler } from '../../../src/main/adapters/ipc/handlers/react-parts';
import { chatReactPartText } from '../../../src/shared/ipc/channels/chat';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = new TextEncoder().encode('{"v":"5","fr":60,"ip":0,"op":9}');
const roots: string[] = [];
const setup = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'react-parts-'));
  roots.push(root);
  const dir = reactPartsDir(root);
  return { root, dir, parts: createDesktopReactParts({ dir }) };
};
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

describe('desktop react part files', () => {
  it('list names the saved parts and the leftover temp files, and nothing else; remove deletes only those', async () => {
    const { dir, parts } = setup();
    expect(await parts.list!()).toEqual({ parts: [], temps: [] }); // no folder yet
    await parts.save(sha(bytes), bytes);
    const temp = `${'a'.repeat(64)}.${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.tmp`;
    writeFileSync(path.join(dir, temp), 'half');
    writeFileSync(path.join(dir, 'notes.txt'), 'x');
    mkdirSync(path.join(dir, 'b'.repeat(64)));
    expect(await parts.list!()).toEqual({ parts: [sha(bytes)], temps: [temp] });
    for (const bad of ['notes.txt', '../x', 'b'.repeat(64)]) await parts.remove!(bad);
    expect(readdirSync(dir).sort()).toEqual([sha(bytes), 'b'.repeat(64), 'notes.txt', temp].sort());
    await parts.remove!(temp);
    await parts.remove!(sha(bytes));
    await parts.remove!(sha(bytes)); // already gone: no throw
    expect(readdirSync(dir).sort()).toEqual(['b'.repeat(64), 'notes.txt']);
  });

  it('keeps parts under userData/reacts', () => {
    expect(reactPartsDir('/data')).toBe('/data/reacts');
  });

  it('save then has is true; the path is r/<sha256> and the file holds the bytes', async () => {
    const { dir, parts } = setup();
    expect(await parts.has(sha(bytes))).toBe(false);
    const localPath = await parts.save(sha(bytes), bytes);
    expect(localPath).toBe(`r/${sha(bytes)}`);
    expect(await parts.has(sha(bytes))).toBe(true);
    expect(readFileSync(path.join(dir, sha(bytes)))).toEqual(Buffer.from(bytes));
    expect(await parts.text(localPath)).toBe(new TextDecoder().decode(bytes));
    expect(parts.url(localPath)).toBe(`media://r/${sha(bytes)}`);
  });

  it('two concurrent saves of the same sha256 leave one complete file and no temp file', async () => {
    const { dir, parts } = setup();
    await Promise.all([parts.save(sha(bytes), bytes), parts.save(sha(bytes), bytes)]);
    expect(readdirSync(dir)).toEqual([sha(bytes)]);
    expect(await parts.text(`r/${sha(bytes)}`)).toBe(new TextDecoder().decode(bytes));
  });

  it('refuses bytes that are not the sha256 and a name that is not a sha256', async () => {
    const { dir, parts } = setup();
    await expect(parts.save(sha(bytes), new Uint8Array([1, 2, 3]))).rejects.toThrow();
    await expect(parts.save('../escape', bytes)).rejects.toThrow();
    await expect(parts.save(sha(bytes).toUpperCase(), bytes)).rejects.toThrow();
    expect(() => readdirSync(dir)).toThrow(); // nothing was created
    expect(await parts.has('../escape')).toBe(false);
  });

  it('reads only a validated sha256 inside its folder', async () => {
    const { root, dir, parts } = setup();
    await parts.save(sha(bytes), bytes);
    await expect(readReactPart(dir, `r/${sha(bytes)}`)).resolves.toEqual(new Uint8Array(bytes));
    await expect(readReactPart(dir, sha(bytes))).resolves.toEqual(new Uint8Array(bytes));
    for (const bad of ['../reacts/' + sha(bytes), `r/../${sha(bytes)}`, `r/${sha(bytes).toUpperCase()}`, `x/${sha(bytes)}`, `r/${sha(bytes)}/x`, '', path.join(root, 'x')]) {
      await expect(readReactPart(dir, bad)).resolves.toBeNull();
    }
    await expect(parts.text('r/../etc')).rejects.toThrow();
    expect(() => parts.url('r/..')).toThrow();
  });

  it('logs a failed write at warn with the first 12 of the sha256 and rethrows', async () => {
    const { root } = setup();
    const warn = vi.fn();
    // The folder cannot be created: a file sits where it should be.
    const blocked = createDesktopReactParts({ dir: path.join(root, 'file', 'reacts'), log: { warn } });
    await (await import('node:fs/promises')).writeFile(path.join(root, 'file'), 'x');
    await expect(blocked.save(sha(bytes), bytes)).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith('react.part_write_failed', expect.objectContaining({ sha256: sha(bytes).slice(0, 12), bytes: bytes.byteLength }));
  });

  it('emits react.part_write_failed to the observer with a stack_hash and no error text or path', async () => {
    const { root } = setup();
    const events: { event: string; [k: string]: unknown }[] = [];
    const dir = path.join(root, 'file', 'reacts');
    const blocked = createDesktopReactParts({ dir, observe: { emit: (event, fields) => events.push({ event, ...fields }) } });
    await (await import('node:fs/promises')).writeFile(path.join(root, 'file'), 'x');
    await expect(blocked.save(sha(bytes), bytes)).rejects.toThrow();
    expect(events).toEqual([{ event: 'react.part_write_failed', sha256: sha(bytes).slice(0, 12), bytes: bytes.byteLength, stack_hash: expect.stringMatching(/^[0-9a-f]+$/) }]);
    expect(JSON.stringify(events)).not.toContain(root);
  });
});

describe('chat:reactPartText', () => {
  it('reads a saved part by r/<sha256> and refuses everything else', async () => {
    const { dir, parts } = setup();
    await parts.save(sha(bytes), bytes);
    const handle = makeReactPartTextHandler(dir);
    const ctx = {} as never;
    await expect(handle({ localPath: `r/${sha(bytes)}` }, ctx)).resolves.toEqual({ text: new TextDecoder().decode(bytes) });
    await expect(handle({ localPath: `r/${'c'.repeat(64)}` }, ctx)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(handle({ localPath: '../../etc/passwd' }, ctx)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('the channel schema takes only r/<sha256>', () => {
    const ok = chatReactPartText.request.safeParse;
    expect(ok({ localPath: `r/${sha(bytes)}` }).success).toBe(true);
    for (const localPath of [sha(bytes), `r/${sha(bytes).toUpperCase()}`, `r/../${sha(bytes)}`, `r/${sha(bytes)}/x`, '/etc/passwd', `r/${sha(bytes)}\n`]) expect(ok({ localPath }).success).toBe(false);
    expect(ok({ localPath: `r/${sha(bytes)}`, extra: 1 }).success).toBe(false);
  });
});

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BAR_KEYS, MAPPING, seedId } from '../../../scripts/reaction-keys.mjs';

const dirOf = (key: string): string => MAPPING[key] as string;
const script = path.resolve(__dirname, '../../../scripts/import-reaction-assets.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

describe('import-reaction-assets script', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'reaction-assets-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** A Telegram-like source tree holding 2 of the 33 seeded reacts; like has no effect.json. */
  async function source(): Promise<string> {
    const src = path.join(root, 'src');
    const like = { dir: '02_Thumbs_Up', jsons: ['hover', 'center', 'activate'] };
    const heart = { dir: '01_Red_Heart', jsons: ['hover', 'center', 'around', 'effect', 'activate'] };
    for (const r of [like, heart]) {
      await mkdir(path.join(src, r.dir), { recursive: true });
      await mkdir(path.join(src, 'json', r.dir), { recursive: true });
      await writeFile(path.join(src, r.dir, 'idle.webp'), 'webp');
      await writeFile(path.join(src, r.dir, 'appear.tgs'), 'not copied');
      for (const j of r.jsons) await writeFile(path.join(src, 'json', r.dir, `${j}.json`), '{}');
    }
    return src;
  }

  it('copies only the six bar keys, warns about each missing file, and exits 0', async () => {
    const src = await source();
    const dest = path.join(root, 'dest');
    const result = run('--src', src, '--dest', dest);
    expect(result.status).toBe(0);
    expect((await readdir(path.join(dest, 'like'))).sort()).toEqual(['activate.json', 'center.json', 'hover.json', 'idle.webp']);
    expect((await readdir(path.join(dest, 'heart'))).sort()).toEqual(['activate.json', 'around.json', 'center.json', 'effect.json', 'hover.json', 'idle.webp']);
    expect(result.stderr).toContain('like/effect.json');
    expect(result.stderr).toContain('like/around.json');
    expect(result.stderr).not.toContain('heart/');
    // One line per bundled key; the other twenty-six come from the server, so none of them is copied.
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(6);
    for (const key of BAR_KEYS) expect(lines.some((l) => l.startsWith(`${key} <-`))).toBe(true);
    // The source also has no other key here, so add one: it must not be copied.
    await mkdir(path.join(src, dirOf('dislike')), { recursive: true });
    await writeFile(path.join(src, dirOf('dislike'), 'idle.webp'), 'webp');
    expect(run('--src', src, '--dest', dest).status).toBe(0);
    expect((await readdir(dest)).filter((n) => !n.startsWith('.') && n !== 'bundled.json').sort()).toEqual(['heart', 'like']);
  });

  /** A source with all 33 keys: idle.webp (a real WebP signature) and five Lottie files each, every file different. */
  async function fullSource(): Promise<string> {
    const src = path.join(root, 'full');
    for (const [key, dir] of Object.entries(MAPPING)) {
      await mkdir(path.join(src, dir), { recursive: true });
      await mkdir(path.join(src, 'json', dir), { recursive: true });
      await writeFile(path.join(src, dir, 'idle.webp'), Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from(key)]));
      for (const j of ['hover', 'center', 'around', 'effect', 'activate']) {
        await writeFile(path.join(src, 'json', dir, `${j}.json`), JSON.stringify({ key, part: j }));
      }
    }
    return src;
  }
  const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

  it('default mode writes bundled.json with the sha256 of every copied file', async () => {
    const dest = path.join(root, 'dest');
    expect(run('--src', await fullSource(), '--dest', dest).status).toBe(0);
    const bundled = JSON.parse(await readFile(path.join(dest, 'bundled.json'), 'utf8')) as Record<string, Record<string, string>>;
    expect(Object.keys(bundled).sort()).toEqual([...BAR_KEYS].sort());
    for (const key of BAR_KEYS) {
      expect(Object.keys(bundled[key]!).sort()).toEqual(['activate', 'around', 'center', 'effect', 'hover', 'idle']);
      for (const [part, hash] of Object.entries(bundled[key]!)) {
        const file = part === 'idle' ? 'idle.webp' : `${part}.json`;
        expect(hash).toBe(sha(await readFile(path.join(dest, key, file))));
      }
    }
    // The root holds only the marker and the list, never a react folder's file.
    expect((await readdir(dest)).filter((n) => n.startsWith('.') || n.endsWith('.json')).sort()).toEqual(['.format', 'bundled.json']);
  });

  describe('--manifest', () => {
    type Entry = { id: string; key: string; version: number; display_name: string; parts: Record<string, { file: string; sha256: string; bytes: number }> };
    const read = async (file: string) => (JSON.parse(await readFile(file, 'utf8')) as { reacts: Entry[] }).reacts;

    it('writes the loader manifest: 33 seeded ids, version 1, parts that match the files beside it', async () => {
      const out = path.join(root, 'react-manifest', 'manifest.json');
      const result = run('--src', await fullSource(), '--manifest', out);
      expect(result.status).toBe(0);
      const reacts = await read(out);
      expect(reacts).toHaveLength(33);
      expect(reacts.map((r) => r.key)).toEqual(Object.keys(MAPPING));
      for (const r of reacts) {
        expect(r.id).toBe(seedId(r.key));
        expect(r.version).toBe(1);
        expect(Object.keys(r.parts).sort()).toEqual(['activate', 'around', 'center', 'effect', 'hover', 'idle']);
        for (const p of Object.values(r.parts)) {
          const bytes = await readFile(path.join(path.dirname(out), p.file));
          expect(p.sha256).toBe(sha(bytes));
          expect(p.bytes).toBe(bytes.length);
        }
        expect(r.parts.idle!.file).toBe(`${r.key}/idle.webp`);
        expect(r.parts.hover!.file).toBe(`${r.key}/hover.json`);
      }
      expect(reacts[0]).toMatchObject({ id: '00000000-0000-7000-8000-000000000001', key: 'like', display_name: 'Like' });
      expect(reacts.find((r) => r.key === 'mindblown')).toMatchObject({ id: '00000000-0000-7000-8000-000000000012', display_name: 'Mind blown' });
      // One summary line, not one per key.
      expect(result.stdout.trim().split('\n')).toHaveLength(1);
      expect(result.stdout).toContain('keys=33');
    });

    it('a second run with unchanged files keeps every version; one changed part bumps only that react', async () => {
      const src = await fullSource();
      const out = path.join(root, 'react-manifest', 'manifest.json');
      expect(run('--src', src, '--manifest', out).status).toBe(0);
      const first = await read(out);
      expect(run('--src', src, '--manifest', out).status).toBe(0);
      expect((await read(out)).map((r) => [r.key, r.version])).toEqual(first.map((r) => [r.key, r.version]));

      await writeFile(path.join(src, 'json', dirOf('fire'), 'effect.json'), JSON.stringify({ edited: true }));
      const result = run('--src', src, '--manifest', out);
      expect(result.status).toBe(0);
      const third = await read(out);
      for (const r of third) expect(r.version).toBe(r.key === 'fire' ? 2 : 1);
      expect(third.find((r) => r.key === 'fire')!.parts.effect!.sha256).toBe(sha(JSON.stringify({ edited: true })));
      expect(result.stdout).toContain('fire v1->v2');
    });

    it('skips a react whose source has no idle picture (a published react needs one) and says so', async () => {
      const src = await fullSource();
      await rm(path.join(src, dirOf('moon'), 'idle.webp'));
      const out = path.join(root, 'react-manifest', 'manifest.json');
      const result = run('--src', src, '--manifest', out);
      expect(result.status).toBe(0);
      expect((await read(out)).map((r) => r.key)).not.toContain('moon');
      expect(result.stderr).toContain('moon/idle.webp');
    });

    it('exits 1 when --src does not exist and leaves no manifest', () => {
      const out = path.join(root, 'react-manifest', 'manifest.json');
      expect(run('--src', path.join(root, 'nope'), '--manifest', out).status).toBe(1);
    });
  });

  it('exits 1 when --src does not exist', () => {
    const result = run('--src', path.join(root, 'nope'), '--dest', path.join(root, 'dest'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nope');
  });

  it('lottie mode leaves the marker `.format` = lottie at the folder root, not inside a react folder', async () => {
    const dest = path.join(root, 'dest');
    expect(run('--src', await source(), '--dest', dest).status).toBe(0);
    expect((await readFile(path.join(dest, '.format'), 'utf8')).trim()).toBe('lottie');
    // The build globs `*/*`: a marker at the root is never one of its files.
    expect((await readdir(dest)).filter((n) => n.startsWith('.'))).toEqual(['.format']);
  });

  describe('--format svg', () => {
    const KEYS = ['angry', 'haha', 'heart', 'like', 'sad', 'wow'];

    it('writes only idle.svg per key and the marker, with no source folder', async () => {
      const dest = path.join(root, 'dest');
      const result = run('--format', 'svg', '--src', path.join(root, 'no-such-source'), '--dest', dest);
      expect(result.status).toBe(0);
      expect((await readdir(dest)).sort()).toEqual(['.format', ...KEYS]);
      for (const key of KEYS) expect(await readdir(path.join(dest, key))).toEqual(['idle.svg']);
      expect((await readFile(path.join(dest, '.format'), 'utf8')).trim()).toBe('svg');
    });

    it('writes small, valid, inert vector files: a 64x64 viewBox, no script, no external reference', async () => {
      const dest = path.join(root, 'dest');
      run('--format', 'svg', '--dest', dest);
      const texts = new Set<string>();
      for (const key of KEYS) {
        const file = path.join(dest, key, 'idle.svg');
        const text = await readFile(file, 'utf8');
        texts.add(text);
        expect((await stat(file)).size).toBeLessThan(2048);
        expect(text.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"')).toBe(true);
        expect(text.trim().endsWith('</svg>')).toBe(true);
        expect(text).not.toMatch(/<script|<foreignObject|<image|<use|<style|\bon\w+=|javascript:|href=|url\(|<!ENTITY/i);
        // Only the one xmlns URL is a URL at all.
        expect(text.match(/https?:\/\/[^"']+/g)).toEqual(['http://www.w3.org/2000/svg']);
        // Well-formed enough that every tag opened is closed (no stray angle brackets).
        expect((text.match(/</g) ?? []).length).toBe((text.match(/>/g) ?? []).length);
      }
      expect(texts.size).toBe(KEYS.length); // one drawing per key, not the same file six times
    });

    it('clears a lottie import first: no json, no webp is left to animate or to be drawn instead', async () => {
      const dest = path.join(root, 'dest');
      run('--src', await source(), '--dest', dest);
      expect(await readdir(path.join(dest, 'heart'))).toContain('hover.json');
      expect(run('--format', 'svg', '--dest', dest).status).toBe(0);
      for (const key of KEYS) expect(await readdir(path.join(dest, key))).toEqual(['idle.svg']);
    });

    it('a later lottie import removes the svg, so idle.svg cannot win over idle.webp', async () => {
      const dest = path.join(root, 'dest');
      run('--format', 'svg', '--dest', dest);
      expect(run('--src', await source(), '--dest', dest).status).toBe(0);
      expect(await readdir(path.join(dest, 'heart'))).not.toContain('idle.svg');
      expect(await readdir(path.join(dest, 'like'))).not.toContain('idle.svg');
      expect((await readFile(path.join(dest, '.format'), 'utf8')).trim()).toBe('lottie');
    });
  });

  it('a failed lottie import (no source) leaves what was there, marker included', async () => {
    const dest = path.join(root, 'dest');
    run('--format', 'svg', '--dest', dest);
    expect(run('--src', path.join(root, 'nope'), '--dest', dest).status).toBe(1);
    expect((await readFile(path.join(dest, '.format'), 'utf8')).trim()).toBe('svg');
  });

  it('exits 1 on an unknown --format', () => {
    const result = run('--format', 'gif', '--dest', path.join(root, 'dest'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('gif');
  });

  describe('--format sprite', () => {
    it('writes the lottie files AND a sprite sheet + manifest per clip, marker sprite', async () => {
      const src = await source();
      await writeFile(path.join(src, 'json', '01_Red_Heart', 'hover.json'), JSON.stringify({ ip: 0, op: 120, fr: 60, w: 512, h: 512 }));
      const dest = path.join(root, 'dest');
      const result = spawnSync(process.execPath, [script, '--format', 'sprite', '--src', src, '--dest', dest], { encoding: 'utf8', env: { ...process.env, BAKE_SPRITES_FAKE: '1' } });
      expect(result.status).toBe(0);
      const heart = (await readdir(path.join(dest, 'heart'))).sort();
      expect(heart).toContain('hover.json');
      expect(heart).toContain('hover.sprite.webp');
      expect(heart).toContain('hover.sprite.json');
      expect(JSON.parse(await readFile(path.join(dest, 'heart', 'hover.sprite.json'), 'utf8'))).toMatchObject({ frames: 120, fps: 60, cell: 224 });
      expect((await readFile(path.join(dest, '.format'), 'utf8')).trim()).toBe('sprite');
      expect(result.stdout).toMatch(/heart\/hover: sheet \d+ B, decoded \d+ B/);
    });

    it('an unknown format still exits 1', () => {
      expect(run('--format', 'webgl', '--dest', path.join(root, 'dest')).status).toBe(1);
    });
  });
});

import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../../../scripts/import-reaction-assets.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

describe('import-reaction-assets script', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'reaction-assets-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** A Telegram-like source tree holding 2 of the 26 seeded reacts; like has no effect.json. */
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

  it('copies what the source has, warns about each missing file, and exits 0', async () => {
    const src = await source();
    const dest = path.join(root, 'dest');
    const result = run('--src', src, '--dest', dest);
    expect(result.status).toBe(0);
    expect((await readdir(path.join(dest, 'like'))).sort()).toEqual(['activate.json', 'center.json', 'hover.json', 'idle.webp']);
    expect((await readdir(path.join(dest, 'heart'))).sort()).toEqual(['activate.json', 'around.json', 'center.json', 'effect.json', 'hover.json', 'idle.webp']);
    expect(result.stderr).toContain('like/effect.json');
    expect(result.stderr).toContain('like/around.json');
    expect(result.stderr).not.toContain('heart/');
    // One line per seeded key.
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(26);
    for (const key of ['like', 'heart', 'haha', 'wow', 'sad', 'angry', 'dislike', 'moon']) expect(lines.some((l) => l.startsWith(`${key} <-`))).toBe(true);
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

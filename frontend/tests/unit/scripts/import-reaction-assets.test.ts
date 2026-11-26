import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../../../scripts/import-reaction-assets.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

describe('import-reaction-assets script', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'reaction-assets-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** A Telegram-like source tree holding 2 of the 6 seeded reacts; like has no effect.json. */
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
    expect(lines).toHaveLength(6);
    for (const key of ['like', 'heart', 'haha', 'wow', 'sad', 'angry']) expect(lines.some((l) => l.startsWith(`${key}`))).toBe(true);
  });

  it('exits 1 when --src does not exist', () => {
    const result = run('--src', path.join(root, 'nope'), '--dest', path.join(root, 'dest'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nope');
  });
});

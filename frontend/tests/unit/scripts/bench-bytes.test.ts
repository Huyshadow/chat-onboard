import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { measureBytes, renderBytes } from '../../../scripts/bench/bytes.mjs';

// A fake build: hashed chunk names like Vite's, with the content markers bytes.mjs looks for.
function fakeBuild(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bench-bytes-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
  return dir;
}
const full = {
  'reaction-lottie.worker-AAA.js': 'w'.repeat(100),
  'dotlottie-player-BBB.wasm': 'x'.repeat(1000),
  'dotlottie-player-CCC.js': 'y'.repeat(10),
  'index-DDD.js': `class DotLottie{} ${'d'.repeat(200)}`,
  'index-EEE.js': `throw Error("tlottie: fetch failed") ${'t'.repeat(50)}`,
  'tlottie.worker-FFF.js': 'f'.repeat(20),
  'tlottie-GGG.wasm': 'g'.repeat(500),
  'lottie_light-HHH.js': 'h'.repeat(300),
  'lottie_light_canvas-III.js': 'i'.repeat(400),
  'hover-JJJ.json': '{"v":1}'.repeat(10),
  'effect-KKK.json': '{"v":2}'.repeat(20),
  'idle-LLL.webp': 'l'.repeat(30),
  'hover.sprite-MMM.webp': 'm'.repeat(5000),
  'hover.sprite-NNN.json': '{}',
  'main_window-OOO.js': 'o'.repeat(700),
  'bench-renderers-PPP.js': 'p'.repeat(40),
};

describe('measureBytes', () => {
  it('sizes each renderer as its own code plus the clip set it plays', () => {
    const m = measureBytes(fakeBuild(full));
    const of = (k: string) => { const r = m.kinds.find((x) => x.kind === k)!; return { code: r.code!, clips: r.clips! }; };
    expect(of('thorvg-worker').code.raw).toBe(1110);
    expect(of('cached-blit-shared').code.raw).toBe(1110 + 40);
    expect(of('thorvg-main').code.raw).toBe(1000 + 10 + 'class DotLottie{} '.length + 200);
    expect(of('tlottie').code.raw).toBe(570 + 'throw Error("tlottie: fetch failed") '.length);
    expect(of('lottie-svg').code.raw).toBe(300);
    expect(of('lottie-canvas').code.raw).toBe(400);
    expect(of('js-sprite').code.raw).toBe(0);
    expect(of('thorvg-worker').clips.raw).toBe(70 + 140 + 30);
    expect(of('js-sprite').clips.raw).toBe(5000 + 2 + 30);
    expect(of('thorvg-worker').code.gz).toBeGreaterThan(0);
    expect(of('thorvg-worker').code.gz).toBeLessThan(1110);
  });

  it('a renderer whose chunks are not in this build says so instead of 0', () => {
    // A shipped build: the bench module is the empty stub, so cached-blit-shared (which reuses the worker's chunks) is gone too.
    const slim = { ...Object.fromEntries(Object.entries(full).filter(([n]) => !/lottie_light|^tlottie|index-EEE|sprite|bench-renderers/.test(n))), 'bench-renderers.off-QQQ.js': 'export{}' };
    const m = measureBytes(fakeBuild(slim));
    expect(m.kinds.find((r) => r.kind === 'cached-blit-shared')).toMatchObject({ code: null, missing: 'not in this build' });
    expect(m.kinds.find((r) => r.kind === 'tlottie')).toMatchObject({ code: null, missing: 'not in this build' });
    expect(m.kinds.find((r) => r.kind === 'js-sprite')).toMatchObject({ clips: null, missing: 'not in this build' });
    expect(m.kinds.find((r) => r.kind === 'thorvg-worker')!.code!.raw).toBe(1110);
  });

  it('the shipped total counts every file once: all the code, both clip sets and the main bundle', () => {
    const m = measureBytes(fakeBuild(full));
    const all = Object.values(full).reduce((a, b) => a + b.length, 0);
    expect(m.shipped.raw).toBe(all);
  });
});

describe('renderBytes', () => {
  it('prints one row per renderer, MB with 2 decimals, and the reason for a missing renderer', () => {
    const slim = Object.fromEntries(Object.entries(full).filter(([n]) => !/^tlottie|index-EEE/.test(n)));
    const md = renderBytes(measureBytes(fakeBuild(slim)), { build: 'test' });
    expect(md).toContain('| thorvg-worker |');
    expect(md).toContain('| tlottie | not in this build |');
    expect(md).toMatch(/Shipped in this build/);
  });
});

// Renderer benchmark, weight: the bytes each reaction renderer costs a device, read from a real build
// (pnpm bench:bytes [build assets dir], default .vite/renderer/main_window/assets — the desktop renderer build).
// A renderer = its own code chunks + the clip set it plays (Lottie JSON or baked sprite sheets). Raw is what an uncompressed
// server sends; gzip level 9 and brotli quality 11 are what a compressing server or an app update zip would send.
// Web loads only the chosen renderer's chunks, and each clip on its first play; desktop ships every file in app.asar,
// so "shipped" (every file once) is what an app update downloads.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const CLIPS = /^(hover|center|around|effect|activate)-[^.]+\.json$/;
const IDLE = /^idle-[^.]+\.webp$/;
const SPRITE = /\.sprite-[^.]+\.(webp|json)$/;

/** Chunk matchers per renderer: a name pattern, plus a content marker for Vite's anonymous `index-*.js` chunks. */
const CODE = {
  thorvgWorker: [/^reaction-lottie\.worker-/, /^dotlottie-player-/],
  thorvgMain: [/^dotlottie-player-/, { name: /^index-.*\.js$/, marker: 'DotLottie' }],
  tlottie: [/^tlottie\.worker-/, /^tlottie-.*\.wasm$/, { name: /^index-.*\.js$/, marker: 'tlottie:' }],
  lottieSvg: [/^lottie_light-/],
  lottieCanvas: [/^lottie_light_canvas-/],
  lottieWorker: [/^lottie-web\.worker-/, /^lottie_light_canvas-/],
  rawWorker: [/^raw-lottie\.worker-/],
  // raw-main's player is in the bench module's chunk (no chunk of its own): the file that carries its error text.
  rawMain: [{ name: /^(?!raw-lottie\.worker-).*\.js$/, marker: 'not a Lottie file' }],
};
// cached-blit-shared reuses the worker's chunks; its own code is in the bench module, which only a REACTION_BENCH=1 build has.
const BENCH_MODULE = /^bench-renderers-[^.]+\.js$/;
const KINDS = [
  ['thorvg-worker', CODE.thorvgWorker, 'lottie'],
  ['cached-blit-shared', [...CODE.thorvgWorker, BENCH_MODULE], 'lottie'],
  ['thorvg-main', CODE.thorvgMain, 'lottie'],
  ['tlottie', CODE.tlottie, 'lottie'],
  ['lottie-svg', CODE.lottieSvg, 'lottie'],
  ['lottie-canvas', CODE.lottieCanvas, 'lottie'],
  ['lottie-worker', CODE.lottieWorker, 'lottie'],
  ['raw-worker', CODE.rawWorker, 'lottie'],
  ['raw-main', CODE.rawMain, 'lottie'],
  ['js-sprite', [], 'sprite'],
];

export function measureBytes(dir) {
  const files = readdirSync(dir).filter((f) => !f.startsWith('.'));
  const cache = new Map();
  // Each file is compressed once, however many renderers count it (brotli 11 over ~30 MB takes a while).
  const sizeOf = (f) => {
    if (!cache.has(f)) {
      const b = readFileSync(path.join(dir, f));
      cache.set(f, { raw: b.length, gz: gzipSync(b, { level: 9 }).length, br: brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length });
    }
    return cache.get(f);
  };
  const sum = (fs) => fs.reduce((a, f) => { const s = sizeOf(f); return { raw: a.raw + s.raw, gz: a.gz + s.gz, br: a.br + s.br }; }, { raw: 0, gz: 0, br: 0 });
  const matches = (m, f) => (m instanceof RegExp ? m.test(f) : m.name.test(f) && readFileSync(path.join(dir, f), 'utf8').includes(m.marker));
  const sets = {
    lottie: files.filter((f) => CLIPS.test(f) || IDLE.test(f)),
    sprite: files.filter((f) => SPRITE.test(f) || IDLE.test(f)),
  };
  const hasSet = { lottie: files.some((f) => CLIPS.test(f)), sprite: files.some((f) => SPRITE.test(f)) };
  const kinds = KINDS.map(([kind, matchers, set]) => {
    const groups = matchers.map((m) => files.filter((f) => matches(m, f)));
    const codeMissing = groups.some((g) => !g.length);
    if (codeMissing || !hasSet[set]) return { kind, set, code: null, clips: null, missing: 'not in this build' };
    const code = sum([...new Set(groups.flat())]);
    const clips = sum(sets[set]);
    return { kind, set, code, clips, total: { raw: code.raw + clips.raw, gz: code.gz + clips.gz, br: code.br + clips.br } };
  });
  return { dir, kinds, shipped: sum(files) };
}

const mb = (n) => (n / 1048576).toFixed(2);
const trio = (s) => `${mb(s.raw)} | ${mb(s.gz)} | ${mb(s.br)}`;

export function renderBytes(m, { build }) {
  const lines = [`# Reaction renderer weight — ${build}`, '', `Build: \`${m.dir}\`. MB = 2^20 bytes; gzip level 9, brotli quality 11.`, ''];
  lines.push('| renderer | code raw | code gzip | code br | clips raw | clips gzip | clips br | total gzip |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const k of m.kinds) {
    if (!k.code) { lines.push(`| ${k.kind} | ${k.missing} | | | | | | |`); continue; }
    lines.push(`| ${k.kind} | ${trio(k.code)} | ${trio(k.clips)} | ${mb(k.total.gz)} |`);
  }
  lines.push('', `Shipped in this build (every file once, what a desktop update carries): ${mb(m.shipped.raw)} MB raw, ${mb(m.shipped.gz)} MB gzip, ${mb(m.shipped.br)} MB brotli.`, '');
  lines.push('Web loads only the chosen renderer\'s chunks and each clip on its first play; desktop ships every file in app.asar.', '');
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = path.resolve(process.argv[2] ?? '.vite/renderer/main_window/assets');
  const md = renderBytes(measureBytes(dir), { build: path.relative(process.cwd(), dir) || dir });
  mkdirSync('.run/bench', { recursive: true });
  writeFileSync('.run/bench/bytes.md', md);
  process.stdout.write(md);
}

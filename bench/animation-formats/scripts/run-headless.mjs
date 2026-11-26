// Headless runner: starts Vite, runs the page in Chromium normally and with 4x CPU throttling,
// writes results/<stamp>-{normal,throttle4x}.json and results/<stamp>-summary.md.
//   node scripts/run-headless.mjs [--rounds 3] [--formats gif,svg] [--scenarios grid,churn] [--bundled]
// By default it uses installed Google Chrome (H.264 support); --bundled uses Playwright's Chromium.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    rounds: { type: 'string', default: '3' },
    formats: { type: 'string' },
    scenarios: { type: 'string' },
    bundled: { type: 'boolean', default: false },
  },
});

const cfg = { rounds: +args.rounds };
if (args.formats) cfg.formats = args.formats.split(',');
if (args.scenarios) cfg.scenarios = args.scenarios.split(',');

const RUNS = [
  { id: 'normal', label: 'Chromium, no throttling', throttle: 1 },
  { id: 'throttle4x', label: 'Chromium, 4x CPU throttling', throttle: 4 },
];

async function runtimeSizes() {
  const files = {
    'lottie-web (lottie.min.js)': 'node_modules/lottie-web/build/player/lottie.min.js',
    'lottie-web light, svg only (lottie_light.min.js)': 'node_modules/lottie-web/build/player/lottie_light.min.js',
    '@rive-app/canvas JS (rive.js)': 'node_modules/@rive-app/canvas/rive.js',
    '@rive-app/canvas wasm (rive.wasm)': 'node_modules/@rive-app/canvas/rive.wasm',
    '@lottiefiles/dotlottie-web JS (index.js)': 'node_modules/@lottiefiles/dotlottie-web/dist/index.js',
    '@lottiefiles/dotlottie-web wasm (ThorVG)': 'node_modules/@lottiefiles/dotlottie-web/dist/dotlottie-player.wasm',
    '@lottiefiles/dotlottie-web worker script': 'node_modules/@lottiefiles/dotlottie-web/dist/dotlottie.worker.js',
  };
  const out = {};
  for (const [name, p] of Object.entries(files)) {
    const buf = await readFile(join(ROOT, p));
    out[name] = { raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length };
  }
  return out;
}

const server = await createServer({ root: ROOT, configFile: join(ROOT, 'vite.config.js'), server: { host: '127.0.0.1', port: 5189, strictPort: false }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls.local[0];

const browser = await chromium.launch({
  channel: args.bundled ? undefined : 'chrome',
  headless: true,
  args: [
    '--enable-precise-memory-info',
    '--js-flags=--expose-gc',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
  ],
});

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const reports = {};
try {
  for (const r of RUNS) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.text().startsWith('[bench]')) console.log(`[${r.id}] ${m.text().slice(8)}`); });
    page.on('pageerror', (e) => console.error(`[${r.id}] page error:`, e.message));
    await page.goto(url);
    if (r.throttle > 1) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: r.throttle });
    }
    const report = await page.evaluate(async (c) => { await window.bench.ready; return window.bench.run(c); }, cfg);
    report.meta.run = r;
    report.meta.browser = `${browser.browserType().name()} ${browser.version()}${args.bundled ? ' (Playwright bundled)' : ' (Google Chrome)'}`;
    report.meta.cpuThrottlingRate = r.throttle;
    reports[r.id] = report;
    await mkdir(join(ROOT, 'results'), { recursive: true });
    await writeFile(join(ROOT, 'results', `${stamp}-${r.id}.json`), JSON.stringify(report, null, 2));
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
}

// ---------- markdown ----------
const METRICS = [
  ['ttffP50', 'TTFF p50 ms', 'low', 1], ['ttffP95', 'TTFF p95 ms', 'low', 1], ['ttffFail', 'TTFF timeouts', 'low', 0],
  ['fpsAvg', 'FPS avg', 'high', 1], ['animFps', 'Anim FPS', 'high', 1], ['frameP95', 'p95 frame ms', 'low', 1], ['pctOver25', '% >25ms', 'low', 1],
  ['longTaskCount', 'Long tasks', 'low', 0], ['longTaskMs', 'Long task ms', 'low', 0], ['heapDeltaMB', 'Heap Δ MB≈', 'low', 2],
];
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
const f = (v, d) => (v === null || v === undefined ? '–' : Number(v).toFixed(d));

function resultsTable(report) {
  const lines = [`| Scenario | Format | ${METRICS.map((m) => m[1]).join(' | ')} |`, `|---|---|${METRICS.map(() => '---:').join('|')}|`];
  const groups = new Map();
  for (const row of report.results) groups.set(row.scenario, [...(groups.get(row.scenario) ?? []), row]);
  for (const [scenario, rows] of groups) {
    const best = {};
    for (const [k, , better, d] of METRICS) {
      const vals = rows.map((x) => x[k]).filter((v) => v !== null && v !== undefined).map((v) => +v.toFixed(d));
      if (vals.length > 1) best[k] = better === 'low' ? Math.min(...vals) : Math.max(...vals);
    }
    rows.forEach((row, i) => {
      const cells = row.skipped
        ? [`skipped: ${row.skipped}`, ...METRICS.slice(1).map(() => '')]
        : METRICS.map(([k, , , d]) => {
          const s = f(row[k], d);
          return best[k] !== undefined && row[k] !== null && +row[k].toFixed(d) === best[k] ? `**${s}**` : s;
        });
      lines.push(`| ${i === 0 ? scenario : ''} | ${row.label} | ${cells.join(' | ')} |`);
    });
  }
  return lines.join('\n');
}

const first = Object.values(reports)[0];
const rt = await runtimeSizes();
const md = [
  `# Reaction animation format benchmark: ${new Date().toISOString().slice(0, 10)}`,
  '',
  `- Browser: ${first.meta.browser}, headless, deviceScaleFactor ${first.meta.devicePixelRatio}`,
  `- Display size ${first.meta.config.sizePx} CSS px; ${first.meta.config.rounds} rounds, median reported; warm-up ${first.meta.config.warmupMs} ms, measure ${first.meta.config.measureMs} ms`,
  `- Skipped: ${Object.entries(first.meta.skipped).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}`,
  '- Best value per scenario in **bold**. Heap Δ is `performance.memory` (approximate; GIF/video decode memory is not in the JS heap).',
  '- Long tasks are counted from mount through the end of the measure window, so they include mount/parse cost.',
  '',
  '## File size (asset)',
  '',
  '| Asset | Raw | Gzip |', '|---|---:|---:|',
  ...Object.values(first.fileSizes).map((s) => `| ${s.name} | ${kb(s.raw)} | ${kb(s.gzip)} |`),
  '| CSS keyframes / WAAPI (code only) | 0 KB file (≈3 KB of CSS/JS in the bundle) | – |',
  '',
  '## Runtime library size (one-time download)',
  '',
  '| Library | Raw | Gzip |', '|---|---:|---:|',
  ...Object.entries(rt).map(([k, s]) => `| ${k} | ${kb(s.raw)} | ${kb(s.gzip)} |`),
  '',
  ...Object.values(reports).flatMap((rep) => [`## ${rep.meta.run.label}`, '', resultsTable(rep), '']),
].join('\n');

await writeFile(join(ROOT, 'results', `${stamp}-summary.md`), md);
console.log(`\nwrote results/${stamp}-{${Object.keys(reports).join(',')}}.json and results/${stamp}-summary.md\n`);
console.log(md);

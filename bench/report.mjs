// The perf matrix report: bench/report.md + bench/report.html from the newest (or given) bench-results/raw-*.json.
//   node report.mjs [--raw=bench-results/raw-….json] [--primary=thorvg-worker] [--baseline=bench-results/raw-<earlier>.json] [--insights=insights.md]
// (conclusion.md, if present, is the hand-written ship verdict under the scoreboard count)
// --extra=bench-results/raw-<lab+storm>.json: the lab and storm cells, when they were run apart from the matrix.
// Every number is the median of the runs of its cell; the spread between runs ((max - min) / median) is shown next to it and a
// spread over 10% is flagged. A number that was not measured is TBD with its reason, never 0. The hand-written insights
// (--insights, default insights.md next to this file) are put in as they are.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const resultsDir = path.join(here, 'bench-results');
const newest = () => readdirSync(resultsDir).filter((f) => /^raw-.*\.json$/.test(f)).sort().at(-1);
const rawFile = path.resolve(arg('raw') ?? path.join(resultsDir, newest() ?? ''));
const raw = JSON.parse(readFileSync(rawFile, 'utf8'));
const config = raw.config ?? JSON.parse(readFileSync(path.join(here, 'bench.config.json'), 'utf8'));
const primary = arg('primary') ?? config.primaryRenderer;
const baseFile = arg('baseline');
const base = baseFile ? JSON.parse(readFileSync(path.resolve(baseFile), 'utf8')) : null;
const insightsFile = path.resolve(arg('insights') ?? path.join(here, 'insights.md'));
const insights = existsSync(insightsFile) ? readFileSync(insightsFile, 'utf8') : null;
// The hand-written verdict (the ship line) goes under the scoreboard count: conclusion.md next to this file, if any.
const conclusionFile = path.join(here, 'conclusion.md');
const conclusion = existsSync(conclusionFile) ? readFileSync(conclusionFile, 'utf8').trim() : null;
const T = config.targets;

// ---- numbers ----
const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const spread = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
  const m = median(v);
  if (v.length < 2 || m === null || m === 0) return null;
  return ((Math.max(...v) - Math.min(...v)) / Math.abs(m)) * 100;
};
const fmt = (x, d = 1) => (x === null || x === undefined ? 'TBD' : Number(x).toLocaleString('vi-VN', { maximumFractionDigits: d }));
const label = (id) => config.renderers.find((r) => r.id === id)?.label ?? id;
const profLabel = (id) => config.profiles.find((p) => p.id === id)?.label ?? id;

const ok = (cells) => cells.filter((c) => c.status === 'ok');
const pageCells = (src, profile, renderer) => ok(src.cells).filter((c) => c.mode === 'page' && c.profile === profile && c.renderer === renderer);
const syncCells = (src) => ok(src.cells).filter((c) => c.mode === 'sync');

/** One metric over the runs of a cell: { v: median, s: spread %, n: runs, all }. */
function stat(cells, get) {
  const all = cells.map((c) => { try { return get(c); } catch { return null; } });
  return { v: median(all), s: spread(all), n: all.filter((x) => typeof x === 'number').length, all };
}

const leakPct = (c) => {
  const b = c.leak?.before;
  const a = c.leak?.after;
  if (!a || !b) return null;
  const g = (x, y) => (typeof x === 'number' && typeof y === 'number' && x > 0 ? ((y - x) / x) * 100 : null);
  return Math.max(...[g(b.heapMb, a.heapMb), g(b.domNodes, a.domNodes), g(b.listeners, a.listeners), b.wasmMb > 0 ? g(b.wasmMb, a.wasmMb) : null].filter((x) => x !== null));
};
const fpsOf = (x) => x?.presentedFps ?? x?.pageFps ?? null;
const scaleRow = (c, n) => c.scale?.find((r) => r.n === n);

const M = {
  idleCpu: (c) => c.baseline?.cpuRendererPct,
  idleGpu: (c) => c.baseline?.cpuGpuPct,
  idleHeap: (c) => c.baseline?.heapMb,
  idleRss: (c) => c.baseline?.rssMb,
  idleFootprint: (c) => c.baseline?.dump?.footprintMb,
  fps: (c) => fpsOf(c.smooth),
  rafFps: (c) => c.smooth?.pageFps,
  animFps: (c) => c.smooth?.animFps,
  dropped: (c) => c.smooth?.droppedPct,
  gapP95: (c) => c.smooth?.presentedGapP95Ms,
  gapP99: (c) => c.smooth?.presentedGapP99Ms,
  gapMax: (c) => c.smooth?.presentedGapMaxMs,
  rafP99: (c) => c.smooth?.p99Ms,
  rafStdev: (c) => c.smooth?.stdevMs,
  longTasks: (c) => c.smooth?.longTasks,
  worstTask: (c) => c.smooth?.worstTaskMs,
  mainMsFrame: (c) => c.smooth?.mainMsPerFrame,
  mainMsS: (c) => c.smooth?.mainMsPerS,
  workerMsS: (c) => c.smooth?.workerMsPerS,
  gpuMsS: (c) => c.smooth?.gpuMsPerS,
  activeCpu: (c) => c.smooth?.cpuRendererPct,
  activeGpu: (c) => c.smooth?.cpuGpuPct,
  offMainCpu: (c) => c.smooth?.cpuOffMainPct,
  activeHeap: (c) => c.smooth?.after?.heapMb,
  wasm: (c) => c.smooth?.after?.wasmMb,
  v8Workers: (c) => c.smooth?.dump?.v8WorkersMb,
  peakRss: (c) => c.smooth?.peakRssMb,
  footprint: (c) => c.smooth?.dump?.footprintMb,
  leak: leakPct,
  leakHeapD: (c) => (c.leak ? c.leak.after.heapMb - c.leak.before.heapMb : null),
  leakWasmD: (c) => (c.leak ? c.leak.after.wasmMb - c.leak.before.wasmMb : null),
  leakDomD: (c) => (c.leak ? c.leak.after.domNodes - c.leak.before.domNodes : null),
  leakLstD: (c) => (c.leak ? c.leak.after.listeners - c.leak.before.listeners : null),
  leakRssD: (c) => (c.leak && c.leak.after.rssMb !== null && c.leak.before.rssMb !== null ? c.leak.after.rssMb - c.leak.before.rssMb : null),
  leakCanvas: (c) => c.leak?.after?.canvases,
  tapP50: (c) => c.tap?.p50,
  tapP95: (c) => c.tap?.p95,
  tapEtP95: (c) => c.tap?.eventTiming?.p95,
  tapTimeouts: (c) => c.tap?.timeouts,
};
const S = {
  e2eP50: (c) => c.sync?.e2e?.p50, e2eP95: (c) => c.sync?.e2e?.p95, e2eP99: (c) => c.sync?.e2e?.p99, e2eN: (c) => c.sync?.e2e?.n,
  sent: (c) => c.sync?.sent, rows: (c) => c.sync?.serverRows,
  lost: (c) => c.sync?.lost, dup: (c) => c.sync?.dup, order: (c) => c.sync?.order,
  reqPerS: (c) => c.sync?.reqPerS, bytes: (c) => c.sync?.bytes?.perReaction, bytesDev: (c) => c.sync?.bytes?.perReactionPerDevice,
  converged: (c) => c.sync?.convergedMs,
  recR: (c) => c.offline?.receiver?.recoveryMs, recS: (c) => c.offline?.sender?.recoveryMs,
  offLost: (c) => (c.offline ? (c.offline.receiver?.lost ?? 0) + (c.offline.sender?.lost ?? 0) + (c.offline.receiver?.dup ?? 0) + (c.offline.sender?.dup ?? 0) : null),
  consistentPct: (c) => {
    const parts = [];
    if (c.sync) for (const p of c.sync.perReceiver ?? []) parts.push(p.final === c.sync.serverRows);
    if (c.offline) for (const k of ['receiver', 'sender']) for (const f of c.offline[k]?.finals ?? []) parts.push(f === c.offline[k].serverRows);
    return parts.length ? (parts.filter(Boolean).length / parts.length) * 100 : null;
  },
};

const P = (profile, renderer, key, src = raw) => stat(pageCells(src, profile, renderer), M[key]);
const Y = (key, src = raw) => stat(syncCells(src), S[key]);
const scaleStat = (profile, renderer, n, get, src = raw) => stat(pageCells(src, profile, renderer), (c) => get(scaleRow(c, n)));

/** The largest N whose plays still keep the target FPS with no long task (the next N is the break point). */
function breakN(profile, renderer) {
  let held = null;
  for (const n of config.scenario.scaleN) {
    const f = scaleStat(profile, renderer, n, fpsOf).v;
    const lt = scaleStat(profile, renderer, n, (r) => r?.longTasks).v;
    if (f === null) return { held, broke: null, tbd: true };
    // Held counts the plays drawn, not asked: past SMALL_CAP the renderer refuses the rest (a static icon), so ×50 draws 40.
    const drawn = scaleStat(profile, renderer, n, (r) => (r ? r.n - (r.refused ?? 0) : null)).v ?? n;
    if (f >= T.smoothFps.value && (lt ?? 0) === 0) held = drawn;
    else return { held, broke: n, tbd: false };
  }
  return { held, broke: null, tbd: false };
}

// ---- the scoreboard: 14 targets ----
const pass = (t, v) => {
  if (v === null || v === undefined) return null;
  switch (t.op) {
    case '<': return v < t.value;
    case '<=': return v <= t.value;
    case '>=': return v >= t.value;
    case '==': return v === t.value;
    default: return null;
  }
};
const D = 'desktop';
const bk = breakN(D, primary);
const integrity = (() => {
  const a = Y('lost').v; const b = Y('dup').v; const c = Y('order').v; const d = Y('offLost').v;
  return [a, b, c].some((x) => x === null) ? null : a + b + c + (d ?? 0);
})();
const recovery = (() => { const r = Y('recR').v; const s = Y('recS').v; return r === null || s === null ? null : Math.max(r, s); })();
const board = [
  { pillar: 'Nhanh', name: 'Tap → Feedback P95', key: 'tapP95Ms', v: P(D, primary, 'tapP95'), unit: 'ms' },
  { pillar: 'Nhanh', name: 'E2E latency P95 (2 receiver)', key: 'e2eP95Ms', v: Y('e2eP95'), unit: 'ms' },
  { pillar: 'Mượt', name: `FPS khi animate (presented, ×${config.scenario.smoothN})`, key: 'smoothFps', v: P(D, primary, 'fps'), unit: 'fps' },
  { pillar: 'Mượt', name: 'Dropped frames', key: 'droppedPct', v: P(D, primary, 'dropped'), unit: '%' },
  { pillar: 'Mượt', name: 'Độ đều: P99 presented interval', key: 'p99IntervalMs', v: P(D, primary, 'gapP99'), unit: 'ms' },
  { pillar: 'Mượt', name: 'Long tasks > 50 ms khi animate', key: 'longTasks', v: P(D, primary, 'longTasks'), unit: '' },
  { pillar: 'Mượt', name: 'Main thread ms/frame', key: 'mainMsPerFrame', v: P(D, primary, 'mainMsFrame'), unit: 'ms' },
  { pillar: 'Đúng', name: 'Lost + dup + order (sync + offline)', key: 'integrity', v: { v: integrity, s: null, n: syncCells(raw).length }, unit: '' },
  { pillar: 'Đúng', name: 'Offline recovery (max receiver/sender)', key: 'offlineRecoveryMs', v: { v: recovery, s: spread(syncCells(raw).map((c) => Math.max(S.recR(c) ?? -1, S.recS(c) ?? -1)).filter((x) => x >= 0)), n: syncCells(raw).length }, unit: 'ms' },
  { pillar: 'Đúng', name: 'Multi-device consistency', key: 'multiDevicePct', v: Y('consistentPct'), unit: '%' },
  { pillar: 'Nhẹ', name: `Request/s khi ${config.scenario.syncHz} taps/s`, key: 'reqPerS', v: Y('reqPerS'), unit: 'req/s' },
  { pillar: 'Nhẹ', name: 'CPU idle (renderer process)', key: 'idleCpuPct', v: P(D, primary, 'idleCpu'), unit: '% core' },
  { pillar: 'Nhẹ', name: `Leak sau ${config.scenario.leakPlays} play/destroy (heap/WASM/DOM/listener)`, key: 'leakGrowthPct', v: P(D, primary, 'leak'), unit: '%' },
  { pillar: 'Scale', name: `Điểm gãy: số anim vẽ được lớn nhất giữ ≥ ${T.smoothFps.value} fps, 0 long task (cap 40)`, key: 'scaleBreakN', v: { v: bk.tbd ? null : bk.held ?? 0, s: null, n: pageCells(raw, D, primary).length }, unit: 'anim' },
].map((r) => ({ ...r, t: T[r.key], ok: pass(T[r.key], r.v.v) }));
const passed = board.filter((r) => r.ok === true).length;
const failedRows = board.filter((r) => r.ok === false);
const tbdRows = board.filter((r) => r.ok === null);
const status = (r) => (r.ok === null ? 'TBD' : r.ok ? 'ĐẠT' : 'TRƯỢT');
const isTemp = (t) => /tạm/.test(t.source);

// ---- environment and sanity ----
const anyPage = ok(raw.cells).find((c) => c.mode === 'page');
const env = anyPage?.env ?? syncCells(raw)[0]?.env ?? {};
const sanity = [];
const hz = [...new Set(ok(raw.cells).map((c) => c.env?.refreshHz).filter(Boolean))];
sanity.push({ check: 'refreshHz đúng màn hình', value: hz.join(', ') || 'TBD', ok: hz.length === 1 });
const spreads = [];
for (const p of config.profiles) for (const r of config.renderers) for (const k of ['fps', 'mainMsFrame', 'activeCpu', 'idleCpu']) {
  const s = P(p.id, r.id, k);
  if (s.s !== null && s.s > 10 && Math.abs(s.v) > 1) spreads.push(`${p.id}/${r.id}/${k} ${fmt(s.s)}%`);
}
sanity.push({ check: 'Lệch giữa run ≤ 10%', value: spreads.length ? spreads.join('; ') : 'mọi ô ≤ 10%', ok: spreads.length === 0 });
const idle = config.renderers.map((r) => [r.id, P(D, r.id, 'idleCpu').v]).filter(([, v]) => v !== null);
sanity.push({ check: 'Idle CPU < 5%', value: idle.map(([r, v]) => `${r} ${fmt(v)}%`).join('; ') || 'TBD', ok: idle.length > 0 && idle.every(([, v]) => v < 5) });
const sentOk = syncCells(raw).every((c) => !c.sync || (c.sync.sent === config.scenario.syncCount && c.sync.e2e.n === c.sync.sent * c.sync.receivers - c.sync.lost));
sanity.push({ check: 'sent = số trigger; e2e.n = sent × receivers − lost', value: syncCells(raw).map((c) => c.sync ? `sent ${c.sync.sent}, rows ${c.sync.serverRows}, e2e.n ${c.sync.e2e.n}, lost ${c.sync.lost}` : '–').join(' | ') || 'TBD', ok: syncCells(raw).length > 0 && sentOk });
const offEff = syncCells(raw).flatMap((c) => (c.offline ? [c.offline.receiver?.offlineEffective, c.offline.sender?.offlineEffective] : []));
sanity.push({ check: 'offlineEffective: true', value: offEff.map(String).join(', ') || 'TBD', ok: offEff.length > 0 && offEff.every(Boolean) });
const failedCells = raw.cells.filter((c) => c.status !== 'ok');
sanity.push({ check: 'Không có ô ✖ / skipped', value: failedCells.length ? failedCells.map((c) => c.key).join(', ') : 'không', ok: failedCells.length === 0 });
const powers = [...new Set(ok(raw.cells).map((c) => c.env?.power).filter(Boolean))];
sanity.push({ check: 'Power ladder = full (không tự giảm hiệu ứng)', value: powers.join(', ') || 'TBD', ok: powers.length > 0 && powers.every((p) => p.startsWith('full')) });

// ---- charts (inline SVG) ----
const COLORS = ['#3b6fd8', '#e0782c', '#2e9d6a', '#b84bb0', '#c9452f', '#6b6b6b', '#1a9db5'];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function barChart({ title, cats, series, unit, target }) {
  const W = 760; const H = 300; const L = 56; const B = 64; const top = 28;
  const vals = series.flatMap((s) => s.values).filter((v) => v !== null);
  const max = Math.max(1, ...vals, target ?? 0) * 1.12;
  const gw = (W - L - 10) / cats.length; const bw = Math.min(28, (gw - 12) / series.length);
  const y = (v) => top + (H - top - B) * (1 - v / max);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}"><text x="${L}" y="16" class="ct">${esc(title)}</text>`;
  for (let i = 0; i <= 4; i++) { const v = (max / 4) * i; svg += `<line x1="${L}" x2="${W - 10}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="ax" text-anchor="end">${fmt(v, max / 4 < 5 ? 2 : 0)}</text>`; }
  cats.forEach((c, i) => {
    const x0 = L + gw * i + (gw - bw * series.length) / 2;
    series.forEach((s, j) => {
      const v = s.values[i];
      if (v === null) { svg += `<text x="${x0 + bw * j + bw / 2}" y="${y(0) - 4}" class="ax" text-anchor="middle">TBD</text>`; return; }
      svg += `<rect x="${x0 + bw * j}" y="${y(v)}" width="${bw - 2}" height="${y(0) - y(v)}" fill="${COLORS[j % COLORS.length]}"><title>${esc(`${c} · ${s.name}: ${fmt(v)} ${unit}`)}</title></rect>`;
      svg += `<text x="${x0 + bw * j + bw / 2 - 1}" y="${y(v) - 3}" class="val" text-anchor="middle">${fmt(v, v < 10 ? 1 : 0)}</text>`;
    });
    svg += `<text x="${L + gw * i + gw / 2}" y="${H - B + 16}" class="ax" text-anchor="middle">${esc(c.length > 22 ? `${c.slice(0, 21)}…` : c)}</text>`;
  });
  if (target !== undefined) svg += `<line x1="${L}" x2="${W - 10}" y1="${y(target)}" y2="${y(target)}" class="tgt"/><text x="${W - 12}" y="${y(target) - 4}" class="tgtl" text-anchor="end">target ${fmt(target)}</text>`;
  series.forEach((s, j) => { svg += `<rect x="${L + j * 150}" y="${H - 22}" width="10" height="10" fill="${COLORS[j % COLORS.length]}"/><text x="${L + j * 150 + 14}" y="${H - 13}" class="ax">${esc(s.name)}</text>`; });
  return `${svg}</svg>`;
}
function lineChart({ title, xs, series, unit, target }) {
  const W = 760; const H = 300; const L = 56; const B = 64; const top = 28; const R = 16;
  const vals = series.flatMap((s) => s.values).filter((v) => v !== null);
  const max = Math.max(1, ...vals, target ?? 0) * 1.1;
  const x = (i) => L + ((W - L - R) * i) / Math.max(1, xs.length - 1);
  const y = (v) => top + (H - top - B) * (1 - v / max);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}"><text x="${L}" y="16" class="ct">${esc(title)}</text>`;
  for (let i = 0; i <= 4; i++) { const v = (max / 4) * i; svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="ax" text-anchor="end">${fmt(v, max / 4 < 5 ? 2 : 0)}</text>`; }
  xs.forEach((n, i) => { svg += `<text x="${x(i)}" y="${H - B + 16}" class="ax" text-anchor="middle">×${n}</text>`; });
  if (target !== undefined) svg += `<line x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}" class="tgt"/><text x="${W - R}" y="${y(target) - 4}" class="tgtl" text-anchor="end">target ${fmt(target)}</text>`;
  series.forEach((s, j) => {
    const pts = s.values.map((v, i) => (v === null ? null : `${x(i)},${y(v)}`)).filter(Boolean);
    svg += `<polyline points="${pts.join(' ')}" fill="none" stroke="${COLORS[j % COLORS.length]}" stroke-width="2.2"/>`;
    s.values.forEach((v, i) => { if (v !== null) svg += `<circle cx="${x(i)}" cy="${y(v)}" r="3.2" fill="${COLORS[j % COLORS.length]}"><title>${esc(`${s.name} ×${xs[i]}: ${fmt(v)} ${unit}`)}</title></circle>`; });
    svg += `<rect x="${L + (j % 3) * 230}" y="${H - 30 + Math.floor(j / 3) * 14}" width="10" height="10" fill="${COLORS[j % COLORS.length]}"/><text x="${L + (j % 3) * 230 + 14}" y="${H - 21 + Math.floor(j / 3) * 14}" class="ax">${esc(s.name)}</text>`;
  });
  return `${svg}</svg>`;
}

const R = config.renderers.map((r) => r.id);
const RL = config.renderers.map((r) => r.label);
const prof = config.profiles;
const byProfile = (key) => prof.map((p) => ({ name: p.label, values: R.map((r) => P(p.id, r, key).v) }));
const charts = {
  fps: barChart({ title: `FPS khi animate ×${config.scenario.smoothN} (presented, trace)`, cats: RL, series: byProfile('fps'), unit: 'fps', target: T.smoothFps.value }),
  main: barChart({ title: 'Main thread ms / frame (trace)', cats: RL, series: byProfile('mainMsFrame'), unit: 'ms', target: T.mainMsPerFrame.value }),
  pacing: barChart({ title: 'P99 presented-frame interval (độ đều)', cats: RL, series: byProfile('gapP99'), unit: 'ms', target: T.p99IntervalMs.value }),
  cpu: barChart({ title: 'CPU khi animate: main vs ngoài main (desktop ×1, ms/s ≈ % core ×10)', cats: RL, series: [
    { name: 'main ms/s', values: R.map((r) => P(D, r, 'mainMsS').v) }, { name: 'worker ms/s', values: R.map((r) => P(D, r, 'workerMsS').v) }, { name: 'GPU/viz ms/s', values: R.map((r) => P(D, r, 'gpuMsS').v) },
  ], unit: 'ms/s' }),
  scaleD: lineChart({ title: 'Scale · FPS theo số animation đồng thời · desktop ×1', xs: config.scenario.scaleN, series: R.map((r, j) => ({ name: RL[j], values: config.scenario.scaleN.map((n) => scaleStat(D, r, n, fpsOf).v) })), unit: 'fps', target: T.smoothFps.value }),
  scaleM: lineChart({ title: 'Scale · FPS theo số animation đồng thời · mid-mobile ×4', xs: config.scenario.scaleN, series: R.map((r, j) => ({ name: RL[j], values: config.scenario.scaleN.map((n) => scaleStat('mid-mobile', r, n, fpsOf).v) })), unit: 'fps', target: T.smoothFps.value }),
  rss: lineChart({ title: 'Scale · peak RSS renderer + GPU (MB) · desktop ×1', xs: config.scenario.scaleN, series: R.map((r, j) => ({ name: RL[j], values: config.scenario.scaleN.map((n) => scaleStat(D, r, n, (x) => x?.peakRssMb).v) })), unit: 'MB' }),
  leak: barChart({ title: `Leak · JS heap trước / giữa / sau ${config.scenario.leakPlays} play/destroy (MB, desktop)`, cats: RL, series: [
    { name: 'trước', values: R.map((r) => stat(pageCells(raw, D, r), (c) => c.leak?.before?.heapMb).v) },
    { name: `sau ${config.scenario.leakPlays / 2}`, values: R.map((r) => stat(pageCells(raw, D, r), (c) => c.leak?.mid?.heapMb).v) },
    { name: `sau ${config.scenario.leakPlays}`, values: R.map((r) => stat(pageCells(raw, D, r), (c) => c.leak?.after?.heapMb).v) },
  ], unit: 'MB' }),
};

// ---- diagrams ----
const cls = (r) => (r.ok === null ? 'tbd' : r.ok ? 'ok' : 'bad');
const tree = [
  'graph LR',
  '  ROOT["Trải nghiệm Reaction tốt"]',
  ...['Nhanh', 'Mượt', 'Đúng', 'Nhẹ', 'Scale'].map((p, i) => `  ROOT --> P${i}["${p}"]`),
  ...board.map((r, i) => {
    const p = ['Nhanh', 'Mượt', 'Đúng', 'Nhẹ', 'Scale'].indexOf(r.pillar);
    return `  P${p} --> M${i}["${r.name.replace(/"/g, "'")}<br/>${fmt(r.v.v)} ${r.unit} · ${r.t.op} ${r.t.value}"]:::${cls(r)}`;
  }),
  '  classDef ok fill:#d9f2e3,stroke:#2e9d6a,color:#0d3b24',
  '  classDef bad fill:#fadcd6,stroke:#c9452f,color:#4a120a',
  '  classDef tbd fill:#ececec,stroke:#8a8a8a,color:#333',
].join('\n');
const seq = `sequenceDiagram
  autonumber
  participant U as Người dùng (Playwright click)
  participant S as Sender page
  participant W as Chat worker / outbox
  participant CS as Chat server
  participant R as Receiver page ×2
  U->>S: pointerdown trên reaction-btn (event.timeStamp = t0)
  S->>S: play() → frame đầu: performance.mark('bench:feedback') = t1
  Note over S: Tap→Feedback = t1 − t0 · Event Timing = input → paint kế tiếp
  S->>W: trigger({id}) · triggers[i].t = Date.now()
  W->>CS: REACT batch (flush ≤ ${'500'} ms) · gate đếm frame + bytes
  CS-->>W: REACT_ACK_BATCH {seq}
  CS-->>R: REACT_SIGNAL {conv, seq}
  R->>CS: GET /api/reacts/log (since cursor) · bytes HTTP
  R->>R: reactsPulled → received.push({rev, t = Date.now()})
  Note over S,R: E2E_k = t(received rev ≥ seq_k) − triggers[k].t · lost/dup/order so với log server`;

// ---- tables ----
const cell = (s, unit = '', d = 1) => (s.v === null ? 'TBD' : `${fmt(s.v, d)}${unit}${s.s !== null && s.s > 10 && Math.abs(s.v) > 1 ? ` ⚠${fmt(s.s, 0)}%` : ''}`);
const table = (head, rows) => `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`;
const perRenderer = (keys) => {
  const rows = [];
  for (const p of prof) for (const r of R) rows.push([profLabel(p.id), label(r), ...keys.map(([k, u, d]) => cell(P(p.id, r, k), u, d))]);
  return rows;
};

const md = [];
const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
md.push(`# Reaction · Performance report (phần 05)\n\n_Sinh lúc ${now} từ \`${path.relative(here, rawFile)}\` · ${ok(raw.cells).length}/${raw.cells.length} ô ok · renderer chính: **${label(primary)}**_\n`);
md.push(`## Kết luận\n\n**Đạt ${passed}/${board.length} target** (${tbdRows.length} TBD). ${failedRows.length ? `Trượt: ${failedRows.map((r) => `${r.pillar} · ${r.name} (${fmt(r.v.v)} ${r.unit} vs ${r.t.op} ${r.t.value})`).join('; ')}.` : 'Không trụ nào trượt.'}\n\n${conclusion ?? '<!-- SHIP: điền tay sau khi đọc insight (conclusion.md) -->'}\n`);
md.push(`## Bảng điểm 4 trụ + scalability\n\n${table(['Trụ', 'Chỉ số', 'Actual (median)', 'Target', 'Nguồn target', 'Status', 'Runs'], board.map((r) => [r.pillar, r.name, `${r.v.v === null ? 'TBD' : `${fmt(r.v.v)} ${r.unit}`}${r.v.s !== null && r.v.s > 10 ? ` ⚠ lệch ${fmt(r.v.s, 0)}%` : ''}`, `${r.t.op} ${r.t.value}`, `${r.t.source}${isTemp(r.t) ? ' ⚑' : ''}`, status(r), String(r.v.n)]))}\n⚑ = target tạm (slide ghi TBD/“cần chốt” hoặc chưa có trên slide).\n`);
md.push(`## Sơ đồ\n\n### Metric tree\n\n\`\`\`mermaid\n${tree}\n\`\`\`\n\n### Điểm đo trên đường đi của một reaction\n\n\`\`\`mermaid\n${seq}\n\`\`\`\n`);
md.push(`## 01 · Nhanh\n\n${table(['Chỉ số', 'Profile', 'p50', 'p95', 'Ghi chú'], [
  ['Tap → Feedback (pointerdown → frame đầu)', profLabel(D), cell(P(D, primary, 'tapP50'), ' ms'), cell(P(D, primary, 'tapP95'), ' ms'), `timeouts ${fmt(P(D, primary, 'tapTimeouts').v, 0)}`],
  ['Tap → Feedback', profLabel('mid-mobile'), cell(P('mid-mobile', primary, 'tapP50'), ' ms'), cell(P('mid-mobile', primary, 'tapP95'), ' ms'), `timeouts ${fmt(P('mid-mobile', primary, 'tapTimeouts').v, 0)}`],
  ['Event Timing (input → paint kế tiếp)', profLabel(D), '–', cell(P(D, primary, 'tapEtP95'), ' ms'), 'mục < 16 ms không được báo → tính 16 ms (cận trên)'],
  ['Event Timing', profLabel('mid-mobile'), '–', cell(P('mid-mobile', primary, 'tapEtP95'), ' ms'), ''],
  ['E2E sender → 2 receiver', profLabel(D), cell(Y('e2eP50'), ' ms'), cell(Y('e2eP95'), ' ms'), `p99 ${cell(Y('e2eP99'), ' ms')} · n ${fmt(Y('e2eN').v, 0)}`],
])}\n_Cách đọc: Tap→Feedback là thời gian từ lúc ngón tay chạm nút tới khi frame đầu của animation lên canvas; E2E là từ lúc bấm ở máy A tới khi máy B vẽ con số mới._\n`);
md.push(`## 02 · Mượt\n\n${charts.fps ? '![fps](#chart-fps)\n\n' : ''}${charts.main ? '![main](#chart-main)\n\n' : ''}${charts.pacing ? '![pacing](#chart-pacing)\n\n' : ''}${table(['Profile', 'Renderer', 'FPS presented', 'FPS rAF', 'FPS anim (player)', 'Dropped %', 'P95 / P99 / max interval', 'rAF stdev', 'Long tasks', 'Worst task', 'Main ms/frame'], prof.flatMap((p) => R.map((r) => [profLabel(p.id), label(r), cell(P(p.id, r, 'fps')), cell(P(p.id, r, 'rafFps')), cell(P(p.id, r, 'animFps')), cell(P(p.id, r, 'dropped'), '%'), `${cell(P(p.id, r, 'gapP95'))} / ${cell(P(p.id, r, 'gapP99'))} / ${cell(P(p.id, r, 'gapMax'))} ms`, cell(P(p.id, r, 'rafStdev'), ' ms', 2), cell(P(p.id, r, 'longTasks'), '', 0), cell(P(p.id, r, 'worstTask'), ' ms', 0), cell(P(p.id, r, 'mainMsFrame'), ' ms', 2)])))}\n_Cách đọc: FPS cho biết bao nhiêu frame lên màn hình; P99 interval cho biết frame có đều không. FPS cao mà P99 cao = giật ngầm._\n`);
md.push(`## 03 · Đúng\n\n${table(['Chỉ số', 'Giá trị (median)', 'Chi tiết'], [
  ['Sent / server rows', `${fmt(Y('sent').v, 0)} / ${fmt(Y('rows').v, 0)}`, `${config.scenario.syncCount} reaction @ ${config.scenario.syncHz}/s, 1 sender + 2 receiver`],
  ['Lost / dup / order (sync)', `${fmt(Y('lost').v, 0)} / ${fmt(Y('dup').v, 0)} / ${fmt(Y('order').v, 0)}`, 'so sánh với log server (GET /reacts/log)'],
  ['Hội tụ sau tap cuối', cell(Y('converged'), ' ms'), 'cả 2 receiver đúng số'],
  ['Offline recovery · receiver offline', cell(Y('recR'), ' ms'), `${config.scenario.offlineSec} s offline, sender bấm ${config.scenario.offlineCount}`],
  ['Offline recovery · sender offline', cell(Y('recS'), ' ms'), 'tap trong lúc offline gửi lại khi online'],
  ['Lost + dup sau offline', cell(Y('offLost'), '', 0), ''],
  ['Multi-device consistency', cell(Y('consistentPct'), '%'), 'số cuối mỗi receiver = log server'],
])}\n_Cách đọc: 0 lost/dup/order nghĩa là mọi máy cuối cùng thấy đúng số người khác đã bấm; recovery là thời gian từ lúc có mạng lại tới khi các máy cùng một con số._\n`);
md.push(`## 04 · Nhẹ\n\n${charts.cpu ? '![cpu](#chart-cpu)\n\n' : ''}${table(['Profile', 'Renderer', 'CPU idle', 'CPU active', 'CPU ngoài main', 'GPU proc active', 'main / worker / GPU ms/s', 'JS heap active', 'WASM', 'V8 workers', 'Peak RSS'], prof.flatMap((p) => R.map((r) => [profLabel(p.id), label(r), cell(P(p.id, r, 'idleCpu'), '%'), cell(P(p.id, r, 'activeCpu'), '%'), cell(P(p.id, r, 'offMainCpu'), '%'), cell(P(p.id, r, 'activeGpu'), '%'), `${cell(P(p.id, r, 'mainMsS'))} / ${cell(P(p.id, r, 'workerMsS'))} / ${cell(P(p.id, r, 'gpuMsS'))}`, cell(P(p.id, r, 'activeHeap'), ' MB'), cell(P(p.id, r, 'wasm'), ' MB', 2), cell(P(p.id, r, 'v8Workers'), ' MB'), cell(P(p.id, r, 'peakRss'), ' MB')])))}\n### Leak: ${config.scenario.leakPlays} lần play/destroy\n\n${charts.leak ? '![leak](#chart-leak)\n\n' : ''}${table(['Profile', 'Renderer', 'Δ heap', 'Δ WASM', 'Δ DOM nodes', 'Δ listeners', 'Δ RSS', 'Canvas còn lại', 'Tăng lớn nhất'], perRenderer([['leakHeapD', ' MB', 2], ['leakWasmD', ' MB', 2], ['leakDomD', '', 0], ['leakLstD', '', 0], ['leakRssD', ' MB'], ['leakCanvas', '', 0], ['leak', '%']]))}\n### Network\n\n${table(['Chỉ số', 'Giá trị'], [['REACT request/s khi bấm ' + config.scenario.syncHz + '/s', cell(Y('reqPerS'), '', 2)], ['Bytes / reaction (mọi device, wire + HTTP pull)', cell(Y('bytes'), ' B')], ['Bytes / reaction / device', cell(Y('bytesDev'), ' B')]])}\n_Cách đọc: CPU % là phần trăm một nhân; “ngoài main” là CPU của process trang trừ thời gian main thread bận (worker, compositor, raster)._\n`);
md.push(`## 05 · Scalability\n\n${charts.scaleD ? '![scaleD](#chart-scaleD)\n\n' : ''}${charts.scaleM ? '![scaleM](#chart-scaleM)\n\n' : ''}${charts.rss ? '![rss](#chart-rss)\n\n' : ''}${table(['Profile', 'Renderer', ...config.scenario.scaleN.map((n) => `×${n} fps`), 'long tasks ×max', 'refused ×max', 'peak RSS ×max', 'Điểm gãy'], prof.flatMap((p) => R.map((r) => { const b = breakN(p.id, r); const nMax = config.scenario.scaleN.at(-1); return [profLabel(p.id), label(r), ...config.scenario.scaleN.map((n) => cell(scaleStat(p.id, r, n, fpsOf))), cell(scaleStat(p.id, r, nMax, (x) => x?.longTasks), '', 0), cell(scaleStat(p.id, r, nMax, (x) => x?.refused), '', 0), cell(scaleStat(p.id, r, nMax, (x) => x?.peakRssMb), ' MB'), b.tbd ? 'TBD' : b.broke === null ? `không gãy tới ×${nMax} (vẽ ${b.held})` : `×${b.broke}`]; })))}\n_Cách đọc: điểm gãy là số animation đồng thời đầu tiên mà trang rớt dưới ${T.smoothFps.value} fps hoặc có long task. Renderer giới hạn ${'40'} play nhỏ cùng lúc (SMALL_CAP): ở ×50 phần dư bị từ chối (refused) và hiện icon tĩnh._\n`);

// Slides
const sNum = (r, k, p = D) => fmt(P(p, r, k).v);

// ---- lab and storm: cells of their own (bench.mjs), from this raw and from --extra ----
const extraFile = arg('extra');
const extra = extraFile ? JSON.parse(readFileSync(path.resolve(extraFile), 'utf8')) : null;
const soloCells = [...ok(raw.cells), ...(extra ? ok(extra.cells) : [])];
const sc = { ...config.scenario, ...(extra?.config?.scenario ?? {}) };
const labStat = (r, n, get) => stat(soloCells.filter((c) => c.lab && c.renderer === r), (c) => get(c.lab.rows.find((x) => x.n === n)));
const stormCells = soloCells.filter((c) => c.storm);
const stormStat = (get) => stat(stormCells, get);
const hasLab = soloCells.some((c) => c.lab);
const hasStorm = stormCells.length > 0;
const labN = sc.labN ?? [12, 40];
const nHi = labN.at(-1);
if (hasLab) {
  charts.lab = barChart({ title: `Lab · FPS lên màn hình · ${sc.labKey}/${sc.labFile} ${sc.labPx} px · DPR ${sc.labDpr}`, cats: RL, series: labN.map((n) => ({ name: `×${n}`, values: R.map((r) => labStat(r, n, fpsOf).v) })), unit: 'fps', target: T.smoothFps.value });
  md.push(`## Lab · workload của bench renderer 23/11 (deck slide 33)\n\n![lab](#chart-lab)\n\nCùng clip với bench cũ: **${sc.labKey}/${sc.labFile}** (hiệu ứng lớn, 1 MB JSON), ${sc.labPx} px, **DPR ${sc.labDpr}**, ${labN.map((n) => `×${n}`).join(' và ')}, ${sc.labSec} s mỗi mức, desktop ×1, chạy qua renderer của app (cap ${'40'} play nhỏ).\n\n${table(['Renderer', ...labN.map((n) => `×${n} Play FPS (player)`), ...labN.map((n) => `×${n} FPS lên màn hình`), `×${nHi} dropped`, `×${nHi} P99 / max interval`, `×${nHi} main ms/frame`, `×${nHi} worker ms/s`, `×${nHi} long tasks`, `×${nHi} CPU renderer`, `×${nHi} peak RSS`],
    R.map((r) => [label(r), ...labN.map((n) => cell(labStat(r, n, (x) => x?.animFps))), ...labN.map((n) => cell(labStat(r, n, fpsOf))), cell(labStat(r, nHi, (x) => x?.droppedPct), '%'),
      `${cell(labStat(r, nHi, (x) => x?.presentedGapP99Ms))} / ${cell(labStat(r, nHi, (x) => x?.presentedGapMaxMs))} ms`, cell(labStat(r, nHi, (x) => x?.mainMsPerFrame), ' ms', 2), cell(labStat(r, nHi, (x) => x?.workerMsPerS)),
      cell(labStat(r, nHi, (x) => x?.longTasks), '', 0), cell(labStat(r, nHi, (x) => x?.cpuRendererPct), '%'), cell(labStat(r, nHi, (x) => x?.peakRssMb), ' MB')]))}\n_Cách đọc: Play FPS là số frame player tự báo; FPS lên màn hình đọc từ Chrome trace (Display::DrawAndSwap). Bench 23/11 chỉ có Play FPS, 1 lượt × 3 s; ở đây ${config.runs} run × ${sc.labSec} s, số = median._\n`);
}
if (hasStorm) {
  const B = (get) => stormStat((c) => get(c.baseline));
  const St = (get) => stormStat((c) => get(c.storm));
  md.push(`## Storm · ${sc.stormDevices} thiết bị × ${sc.stormHz}/s = ${sc.stormDevices * sc.stormHz} reaction/s (deck slide 35)\n\n${label(primary)}, desktop ×1. ${sc.stormDevices} thành viên khác bấm reaction lên ${sc.stormTargets} tin nhắn của chính người xem trong ${sc.stormSec} s (cửa sổ full màn hình; tin trên màn hình: ${fmt(St((x) => x.targetsOnScreen).v, 0)}/${sc.stormTargets}). Lượt 1 đo CPU, frame, RSS. Lượt 2 chạy lại cùng storm, chụp footprint mỗi 3 s (memory dump tốn CPU nên tách khỏi lượt 1).\n\n${table(['Chỉ số', 'Idle 10 s', `Storm ${sc.stormDevices * sc.stormHz}/s`, 'Ghi chú'], [
    ['CPU process trang (% một nhân)', cell(B((x) => x.cpuRendererPct), '%'), cell(St((x) => x.cpuRendererPct), '%'), ''],
    ['CPU GPU process', cell(B((x) => x.cpuGpuPct), '%'), cell(St((x) => x.cpuGpuPct), '%'), ''],
    ['CPU ngoài main (worker, compositor, raster)', '–', cell(St((x) => x.cpuOffMainPct), '%'), 'process trang trừ main thread'],
    ['main / worker / GPU ms/s', '–', `${cell(St((x) => x.mainMsPerS))} / ${cell(St((x) => x.workerMsPerS))} / ${cell(St((x) => x.gpuMsPerS))}`, 'trace'],
    ['FPS lên màn hình', cell(B((x) => x.pageFps)), cell(St((x) => x.presentedFps)), `mục tiêu ≥ ${T.smoothFps.value}`],
    ['Dropped · P99 / max interval', '–', `${cell(St((x) => x.droppedPct), '%')} · ${cell(St((x) => x.presentedGapP99Ms))} / ${cell(St((x) => x.presentedGapMaxMs))} ms`, ''],
    ['Long tasks · worst', cell(B((x) => x.longTasks), '', 0), `${cell(St((x) => x.longTasks), '', 0)} · ${cell(St((x) => x.worstTaskMs), ' ms', 0)}`, '> 50 ms'],
    ['Main ms/frame', '–', cell(St((x) => x.mainMsPerFrame), ' ms', 2), ''],
    ['Footprint toàn Chrome', cell(B((x) => x.dump?.footprintMb), ' MB'), cell(St((x) => x.dumpPeak?.footprintMb), ' MB'), `sau storm: ${cell(St((x) => x.dumpAfter?.footprintMb), ' MB')}`],
    ['Footprint process trang · GPU', `${cell(B((x) => x.dump?.rendererFootprintMb), ' MB')} · ${cell(B((x) => x.dump?.gpuFootprintMb), ' MB')}`, `${cell(St((x) => x.dumpPeak?.rendererFootprintMb), ' MB')} · ${cell(St((x) => x.dumpPeak?.gpuFootprintMb), ' MB')}`, 'mẫu footprint lớn nhất trong storm'],
    ['V8 main · V8 workers', `${cell(B((x) => x.dump?.v8MainMb), ' MB')} · ${cell(B((x) => x.dump?.v8WorkersMb), ' MB')}`, `${cell(St((x) => x.dumpPeak?.v8MainMb), ' MB')} · ${cell(St((x) => x.dumpPeak?.v8WorkersMb), ' MB')}`, ''],
    ['Peak RSS (trang + GPU)', cell(B((x) => x.rssMb), ' MB'), cell(St((x) => x.peakRssMb), ' MB'), 'macOS RSS, đếm cả trang dùng chung'],
    ['Reaction gửi / server lưu', '–', `${cell(St((x) => x.noise?.sent), '', 0)} / ${cell(St((x) => x.noise?.saved), '', 0)}`, 'không lượt nào bị từ chối = không chạm rate limit'],
    ['Animation nhận đã chạy', '–', cell(St((x) => x.playsStarted), '', 0), 'coalescing + receive budget: phần lớn tap chỉ cập nhật số'],
  ])}\n_Cách đọc: footprint là bộ nhớ thật của process (không đếm trùng trang dùng chung như RSS)._\n`);
}
const slide31 = `### Deck slide 31 · Test Environment & Scenarios\n\nFooter mới: “Chrome ${env.chrome ?? '?'} · ${env.refreshHz ?? '?'} Hz · DPR ${env.dpr ?? '?'} (lab: DPR ${sc.labDpr ?? '?'}) · ${env.cpuModel ?? '?'} ${env.cores ?? '?'} core · web build (Chrome thật, headed) · ${config.runs} run, median · kịch bản synthetic”.\n\n${table(['Dòng trên slide', 'Đã đo như thế nào (lần này)'], [
  ['Renderer benchmark', `lab: ${sc.labKey}/${sc.labFile} ${sc.labPx} px, DPR ${sc.labDpr}, ×${labN.join(' / ×')}; thêm smooth ×${config.scenario.smoothN} và scale ×${config.scenario.scaleN.join('/')} với icon 40 px`],
  ['Sender burst', `${config.scenario.syncCount} tap @ ${config.scenario.syncHz}/s qua nút picker thật`],
  ['Multi-device sync', '1 sender + 2 receiver (web) — chưa phải 9 thiết bị; desktop (Electron) chưa chạy trong bench này'],
  ['Reaction storm', `${sc.stormDevices} thiết bị × ${sc.stormHz}/s = ${sc.stormDevices * sc.stormHz}/s lên ${sc.stormTargets} tin nhắn, ${sc.stormSec} s`],
  ['Offline recovery', `receiver và sender offline ${config.scenario.offlineSec} s, ${config.scenario.offlineCount} tap trong lúc offline`],
  ['Resource lifecycle', `idle 10 s vs ×${config.scenario.smoothN} và vs storm; play/destroy ${config.scenario.leakPlays} vòng`],
])}\n`;
md.push(`## Cập nhật slide (deck “Reaction cho nhóm đông trên Zalo PC (1).pptx”)\n\nSố slide trong prompt lệch so với deck (bản 19/12, 40 slide): prompt 27→deck 32, 28→33, 29→34, 30→35.\n\n${slide31}\n### Deck slide 32 · Stable vs unstable (thay minh hoạ bằng số đo, desktop ×1, ×${config.scenario.smoothN})\n\n${table(['Renderer', 'FPS', 'Dropped', 'P99 interval', 'Max interval'], R.map((r) => [label(r), sNum(r, 'fps'), `${sNum(r, 'dropped')}%`, `${sNum(r, 'gapP99')} ms`, `${sNum(r, 'gapMax')} ms`]))}\n### Deck slide 33 · Benchmark 5 renderer (Play FPS theo số reaction cùng lúc)\n\n${hasLab ? `Số lấy từ **lab** (cùng workload với bench 23/11: ${sc.labKey}/${sc.labFile}, ${sc.labPx} px, DPR ${sc.labDpr}), desktop ×1.\n\n${table(['Renderer', ...labN.map((n) => `×${n} Play FPS`), `×${nHi} FPS lên màn hình`, `×${nHi} main ms/frame`, `×${nHi} frame bị bỏ`, `×${nHi} long tasks`], R.map((r) => [label(r), ...labN.map((n) => fmt(labStat(r, n, (x) => x?.animFps).v)), fmt(labStat(r, nHi, fpsOf).v), `${fmt(labStat(r, nHi, (x) => x?.mainMsPerFrame).v, 2)} ms`, `${fmt(labStat(r, nHi, (x) => x?.droppedPct).v)}%`, fmt(labStat(r, nHi, (x) => x?.longTasks).v, 0)]))}\nIcon nhỏ (center.json 40 px, DPR 1, bảng Scalability) thì cả 5 renderer giữ ~60 fps tới ×40: khác biệt chỉ còn ở main ms/frame.\n\n` : `_Chưa có lab: số dưới là icon 40 px, DPR 1 (scale), không so được với bench 23/11._\n\n${table(['Renderer', '×12 desktop', '×40 desktop', '×12 mid ×4', '×40 mid ×4', 'Page FPS ×40', 'Main ms/frame ×40', 'Long tasks ×40'], R.map((r) => [label(r), fmt(scaleStat(D, r, 12, (x) => x?.animFps).v), fmt(scaleStat(D, r, 40, (x) => x?.animFps).v), fmt(scaleStat('mid-mobile', r, 12, (x) => x?.animFps).v), fmt(scaleStat('mid-mobile', r, 40, (x) => x?.animFps).v), fmt(scaleStat(D, r, 40, fpsOf).v), `${fmt(scaleStat(D, r, 40, (x) => x?.mainMsPerFrame).v, 2)} ms`, fmt(scaleStat(D, r, 40, (x) => x?.longTasks).v, 0)]))}\n`}Hàng “Skottie WebGL” đổi thành “${label('lottie-worker')}” (Skottie chưa tích hợp vào app). Footer mới: “${sc.labKey}/${sc.labFile} ${sc.labPx} px · Chrome ${env.chrome ?? '?'} · ${env.refreshHz ?? '?'} Hz · DPR ${sc.labDpr ?? env.dpr ?? '?'} · ${env.cores ?? '?'} core · ${config.runs} run × ${sc.labSec ?? config.scenario.scaleSec} s mỗi ô, median · ${now.slice(0, 10)} · trace Chrome”.\n\n### Deck slide 34 · Cột ACTUAL + STATUS\n\n${table(['Metric', 'Target', 'Actual', 'Status'], [
  ['Tap-to-Feedback', '< 200 ms', `${fmt(P(D, primary, 'tapP95').v)} ms (p95)`, status(board[0])],
  ['E2E Latency P95', '≤ 1 s', `${fmt(Y('e2eP95').v)} ms`, status(board[1])],
  ['20 taps/s', '≤ 2 req/s', `${fmt(Y('reqPerS').v, 2)} req/s`, status(board[10])],
  ['Lost / Duplicate', '0 trong test', `${fmt(Y('lost').v, 0)} / ${fmt(Y('dup').v, 0)} (order ${fmt(Y('order').v, 0)})`, status(board[7])],
  ['Offline Recovery', '≤ 5 s (tạm)', `${fmt(recovery)} ms`, status(board[8])],
  ['Multi-device Consistency', '100% trong test', `${fmt(Y('consistentPct').v)}%`, status(board[9])],
])}\n### Deck slide 35 · CPU / Memory / Scalability (desktop ×1, ${label(primary)} vs lottie-web SVG)\n\n${table(['Ô trên slide', label(primary), label('lottie-svg'), 'Ghi chú'], [
  ['mainMsPerS · workerMsPerS', `${sNum(primary, 'mainMsS')} · ${sNum(primary, 'workerMsS')}`, `${sNum('lottie-svg', 'mainMsS')} · ${sNum('lottie-svg', 'workerMsS')}`, `×${config.scenario.smoothN} animation`],
  ['Baseline vs Active (CPU renderer)', `${sNum(primary, 'idleCpu')}% → ${sNum(primary, 'activeCpu')}%`, `${sNum('lottie-svg', 'idleCpu')}% → ${sNum('lottie-svg', 'activeCpu')}%`, `idle 10 s vs ×${config.scenario.smoothN} animation`],
  ['Baseline vs Storm (CPU trang · GPU)', hasStorm ? `${fmt(stormStat((c) => c.baseline.cpuRendererPct).v)}% → ${fmt(stormStat((c) => c.storm.cpuRendererPct).v)}% · GPU ${fmt(stormStat((c) => c.baseline.cpuGpuPct).v)}% → ${fmt(stormStat((c) => c.storm.cpuGpuPct).v)}%` : 'TBD', '–', `idle 10 s vs storm ${(sc.stormDevices ?? 0) * (sc.stormHz ?? 0)}/s`],
  ['Worker overhead (CPU ngoài main)', `${sNum(primary, 'offMainCpu')}% (≈ ${fmt(stat(pageCells(raw, D, primary), (c) => c.smooth.cpuOffMainPct / c.smooth.stats.peakWorkers).v)}% mỗi worker × ${fmt(stat(pageCells(raw, D, primary), (c) => c.smooth.stats.peakWorkers).v, 0)})`, `${sNum('lottie-svg', 'offMainCpu')}%`, 'ngoài main gồm cả compositor/raster, nên “mỗi worker” là cận trên'],
  ['Tổng CPU khi animate (main + worker + GPU)', ...[primary, 'lottie-svg'].map((r) => { const t = ['mainMsS', 'workerMsS', 'gpuMsS'].map((k) => P(D, r, k).v); return t.some((x) => x === null) ? 'TBD' : `${fmt(t.reduce((x, y) => x + y, 0), 0)} ms/s`; }), 'median từng phần rồi cộng; ms/s ≈ % core × 10'],
  ['JS Heap · WASM · V8 workers', `${sNum(primary, 'activeHeap')} · ${fmt(P(D, primary, 'wasm').v, 2)} · ${sNum(primary, 'v8Workers')} MB`, `${sNum('lottie-svg', 'activeHeap')} · ${fmt(P(D, 'lottie-svg', 'wasm').v, 2)} · ${sNum('lottie-svg', 'v8Workers')} MB`, ''],
  ['Peak process memory (footprint)', hasStorm ? `${fmt(stormStat((c) => c.storm.dumpPeak?.rendererFootprintMb).v)} MB trang · ${fmt(stormStat((c) => c.storm.dumpPeak?.footprintMb).v)} MB toàn Chrome (storm)` : 'TBD', '–', `idle: ${fmt(P(D, primary, 'idleFootprint').v)} MB toàn Chrome; RSS ×${config.scenario.smoothN}: ${sNum(primary, 'peakRss')} vs ${sNum('lottie-svg', 'peakRss')} MB`],
  ['Play/Destroy test', `${config.scenario.leakPlays} vòng: tăng ${sNum(primary, 'leak')}%`, `tăng ${sNum('lottie-svg', 'leak')}%`, 'heap/WASM/DOM/listener lớn nhất'],
  ['Stress test storm', hasStorm ? `${fmt(stormStat((c) => c.storm.presentedFps).v)} fps · dropped ${fmt(stormStat((c) => c.storm.droppedPct).v)}% · ${fmt(stormStat((c) => c.storm.longTasks).v, 0)} long task` : 'TBD', '–', `${(sc.stormDevices ?? 0) * (sc.stormHz ?? 0)} reaction/s, ${sc.stormSec ?? '?'} s`],
  ['Stress / điểm gãy', bk.tbd ? 'TBD' : bk.broke === null ? `không gãy tới ×${config.scenario.scaleN.at(-1)} (vẽ ${bk.held}, cap)` : `gãy ở ×${bk.broke}`, (() => { const b = breakN(D, 'lottie-svg'); return b.tbd ? 'TBD' : b.broke === null ? `không gãy (vẽ ${b.held}, cap)` : `gãy ở ×${b.broke}`; })(), `FPS ≥ ${T.smoothFps.value}, 0 long task`],
])}\n`);

if (base) {
  const rows = [];
  for (const p of prof) for (const r of R) for (const k of ['fps', 'mainMsFrame', 'activeCpu', 'idleCpu', 'peakRss', 'gapP99']) {
    const a = P(p.id, r, k, base).v; const b = P(p.id, r, k).v;
    if (a !== null && b !== null && a !== 0) rows.push([profLabel(p.id), label(r), k, fmt(a), fmt(b), `${fmt(((b - a) / Math.abs(a)) * 100)}%`]);
  }
  for (const k of ['e2eP95', 'reqPerS', 'recR', 'recS']) { const a = Y(k, base).v; const b = Y(k).v; if (a !== null && b !== null && a !== 0) rows.push(['sync', label(primary), k, fmt(a), fmt(b), `${fmt(((b - a) / Math.abs(a)) * 100)}%`]); }
  md.push(`## So với lần đo trước (\`${path.basename(baseFile)}\`)\n\n${table(['Profile', 'Renderer', 'Chỉ số', 'Trước', 'Nay', 'Δ'], rows)}\n`);
}

md.push(`## Insight\n\n${insights ?? '_Chưa có insights.md: viết tay theo công thức Phát hiện → Vì sao → Ảnh hưởng → Hành động._'}\n`);
md.push(`## Môi trường & giới hạn\n\n${table(['Mục', 'Giá trị'], [
  ['Máy', `${env.cpuModel ?? '?'} · ${env.cores ?? '?'} core`], ['Chrome', `${env.chrome ?? '?'} (channel ${config.channel}, headed)`], ['GPU', env.gpu ?? '?'],
  ['Màn hình', `${env.refreshHz ?? '?'} Hz · DPR ${env.dpr ?? '?'}`], ['Runs', `${config.runs} mỗi ô; số = median, ⚠ = lệch giữa run > 10%`],
  ['Profiles', prof.map((p) => `${p.label} (CDP setCPUThrottlingRate ${p.cpu})`).join(', ')],
])}\n### Sanity check\n\n${table(['Kiểm tra', 'Giá trị', 'Đạt'], sanity.map((s) => [s.check, s.value, s.ok ? '✔' : '✖']))}\n### Giới hạn đo\n\n- ×4 là CDP CPU throttling trên tab, không phải máy yếu thật; nó làm chậm main thread của trang. Worker có bị chậm theo hay không được đọc ra từ worker ms/s ×1 vs ×4 (bảng Nhẹ), không giả định.\n- CPU process % ở ×4 KHÔNG dùng được: chính cơ chế throttle của Chrome đốt CPU trong process renderer (idle ×4 đọc ~80% một nhân). Chỉ số CPU chấm điểm lấy ở desktop ×1; ở ×4 chỉ đọc FPS, interval, long task, main ms/frame.\n- JS heap = isolate main của trang (CDP); heap của worker lấy từ memory dump (V8 workers). RSS = \`ps\` của process renderer + GPU (macOS RSS, tính cả trang dùng chung).\n- FPS presented và interval đọc từ Chrome trace (PipelineReporter); trace có chi phí nhỏ trên main thread.\n- E2E ghép tap thứ k với row log thứ k của sender (một sender, một tin nhắn, outbox FIFO): wire không mang benchId.\n- Event Timing chỉ báo mục ≥ 16 ms; tap không có mục được tính 16 ms (cận trên).\n- Skottie WebGL chưa có trong app: cột thứ 5 là ${label('lottie-worker')}.\n`);

const mdText = md.join('\n');
writeFileSync(path.join(here, 'report.md'), mdText);

// ---- HTML ----
const mdToHtml = (text) => {
  // Small Markdown: headings, tables, mermaid blocks, paragraphs, lists, emphasis, code.
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('```mermaid')) { const body = []; i++; while (!lines[i].startsWith('```')) body.push(lines[i++]); out.push(`<pre class="mermaid">${esc(body.join('\n'))}</pre>`); continue; }
    if (l.startsWith('|')) {
      const rows = []; while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]); i--;
      const cellsOf = (r) => r.slice(1, -1).split(' | ').map((c) => inline(c.trim()));
      const [h, , ...b] = rows;
      out.push(`<div class="tw"><table><thead><tr>${cellsOf(h).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${b.map((r) => `<tr>${cellsOf(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    const h = /^(#{1,4}) (.*)$/.exec(l);
    if (h) { const id = h[2].toLowerCase().replace(/[^a-z0-9à-ỹ]+/g, '-'); out.push(`<h${h[1].length} id="${id}">${inline(h[2])}</h${h[1].length}>`); continue; }
    if (/^- /.test(l)) { const items = []; while (i < lines.length && /^- /.test(lines[i])) items.push(lines[i++].slice(2)); i--; out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`); continue; }
    if (/^\d+\. /.test(l)) { const items = []; while (i < lines.length && /^\d+\. /.test(lines[i])) items.push(lines[i++].replace(/^\d+\. /, '')); i--; out.push(`<ol>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ol>`); continue; }
    if (l.startsWith('<!--')) continue;
    if (l.startsWith('![')) { const k = /#chart-(\w+)/.exec(l)?.[1]; if (k && charts[k]) out.push(`<figure>${charts[k]}</figure>`); continue; }
    if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  return out.join('\n');
};
function inline(s) {
  return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:])/g, '$1<em>$2</em>')
    .replace(/\bĐẠT\b/g, '<span class="pill ok">ĐẠT</span>').replace(/\bTRƯỢT\b/g, '<span class="pill bad">TRƯỢT</span>').replace(/(^|>|\s)TBD\b/g, '$1<span class="pill tbd">TBD</span>')
    .replace(/⚠(\d+)%/g, '<span class="warn">⚠$1%</span>');
}
// Charts go after their section's heading.
let body = mdToHtml(mdText);
const after = (heading, html) => { body = body.replace(new RegExp(`(<h2 id="[^"]*">${heading}[^<]*</h2>)`), `$1\n${html}`); };
after('02 · Mượt', `<div class="charts">${charts.fps}${charts.pacing}${charts.main}</div>`);
after('04 · Nhẹ', `<div class="charts">${charts.cpu}${charts.leak}</div>`);
after('05 · Scalability', `<div class="charts">${charts.scaleD}${charts.scaleM}${charts.rss}</div>`);
const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reaction Perf Report</title>
<style>
:root{--bg:#fbfbfa;--fg:#1d1d1b;--mut:#6b6b68;--line:#e3e2de;--card:#fff;--ok:#2e9d6a;--okbg:#d9f2e3;--bad:#c9452f;--badbg:#fadcd6;--tbd:#6b6b6b;--tbdbg:#ececec;--acc:#3b6fd8}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#161615;--fg:#ecebe7;--mut:#a3a29d;--line:#33322f;--card:#1f1f1d;--okbg:#173a2a;--badbg:#4a1d16;--tbdbg:#2d2d2b}}
:root[data-theme="dark"]{--bg:#161615;--fg:#ecebe7;--mut:#a3a29d;--line:#33322f;--card:#1f1f1d;--okbg:#173a2a;--badbg:#4a1d16;--tbdbg:#2d2d2b}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{font-size:28px;margin:8px 0 4px}h2{margin-top:40px;padding-top:12px;border-top:1px solid var(--line)}h3{margin-top:24px}
.tw{overflow-x:auto;margin:12px 0}table{border-collapse:collapse;width:100%;font-size:13.5px;background:var(--card)}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top;white-space:nowrap}th{background:var(--tbdbg)}
td:nth-child(n+2){font-variant-numeric:tabular-nums}code{font:12.5px ui-monospace,Menlo,monospace;background:var(--tbdbg);padding:1px 4px;border-radius:4px}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-weight:600;font-size:12px}.pill.ok{background:var(--okbg);color:var(--ok)}.pill.bad{background:var(--badbg);color:var(--bad)}.pill.tbd{background:var(--tbdbg);color:var(--tbd)}
.warn{color:var(--bad);font-weight:600}.charts{display:grid;grid-template-columns:1fr;gap:16px;margin:16px 0}svg{width:100%;height:auto;background:var(--card);border:1px solid var(--line);border-radius:8px}
svg .ct{font:600 13px sans-serif;fill:var(--fg)}svg .ax{font:11px sans-serif;fill:var(--mut)}svg .val{font:10px sans-serif;fill:var(--fg)}svg .grid{stroke:var(--line)}svg .tgt{stroke:var(--bad);stroke-dasharray:5 4}svg .tgtl{font:11px sans-serif;fill:var(--bad)}
pre.mermaid{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto}
</style></head><body><main>${body}</main>
<script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:true,theme:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'default'});</script>
</body></html>`;
writeFileSync(path.join(here, 'report.html'), html);
console.log(`report: ${passed}/${board.length} targets đạt, ${tbdRows.length} TBD → ${path.join(here, 'report.md')} + report.html`);
for (const s of sanity) console.log(`  ${s.ok ? '✔' : '✖'} ${s.check}: ${s.value}`);

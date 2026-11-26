import { FORMATS, SOURCES } from './formats.js';
import { DEFAULTS, METRICS, run, loadDefaultSources, fileSizes } from './bench.js';

const $ = (sel) => document.querySelector(sel);
const stage = $('#stage');
const preview = $('#preview');
const status = $('#status');
let sources = {};
let lastReport = null;

const fmt = (v, digits) => (v === null || v === undefined ? '–' : Number(v).toFixed(digits));
const kb = (b) => `${(b / 1024).toFixed(1)} KB`;

// ---------- controls ----------
function buildControls() {
  $('#rounds').value = DEFAULTS.rounds;
  $('#size').value = DEFAULTS.sizePx;
  $('#counts').value = DEFAULTS.gridCounts.join(',');
  $('#formats').innerHTML = FORMATS.map((f) =>
    `<label><input type="checkbox" name="format" value="${f.id}" checked> ${f.label}</label>`).join('');
  $('#scenarios').innerHTML = ['grid', 'churn', 'scroll'].map((s) =>
    `<label><input type="checkbox" name="scenario" value="${s}" checked> ${s}</label>`).join('');
  $('#pickers').innerHTML = Object.entries(SOURCES).map(([id, s]) =>
    `<label class="picker">${s.file}<input type="file" data-source="${id}" accept="${s.accept}"><span data-name="${id}"></span></label>`).join('');
  $('#pickers').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    sources[e.target.dataset.source] = { name: file.name, origin: 'picked', bytes: new Uint8Array(await file.arrayBuffer()) };
    await refreshSources();
  });
}

function readConfig() {
  const checked = (name) => [...document.querySelectorAll(`input[name=${name}]:checked`)].map((i) => i.value);
  return {
    rounds: Math.max(1, +$('#rounds').value || DEFAULTS.rounds),
    sizePx: Math.max(8, +$('#size').value || DEFAULTS.sizePx),
    gridCounts: $('#counts').value.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0),
    formats: checked('format'),
    scenarios: checked('scenario'),
  };
}

// ---------- preview + sizes ----------
let previewInstances = [];
async function showPreview(on) {
  for (const { f, ctx, inst } of previewInstances) { inst.destroy(); await f.release(ctx); }
  previewInstances = [];
  preview.replaceChildren();
  if (!on) return;
  for (const f of FORMATS) {
    const cell = document.createElement('figure');
    cell.innerHTML = `<figcaption>${f.label}</figcaption>`;
    preview.appendChild(cell);
    const src = f.source ? sources[f.source] : null;
    if (f.source && !src) { cell.insertAdjacentHTML('afterbegin', '<div class="missing">missing</div>'); continue; }
    if (f.supported && !f.supported()) { cell.insertAdjacentHTML('afterbegin', '<div class="missing">unsupported</div>'); continue; }
    try {
      const ctx = await f.prepare(src);
      const holder = document.createElement('div');
      cell.prepend(holder);
      previewInstances.push({ f, ctx, inst: f.mount(ctx, holder, 64, { loop: true }) });
    } catch (e) {
      cell.insertAdjacentHTML('afterbegin', `<div class="missing">${e.message}</div>`);
    }
  }
}

async function refreshSources() {
  for (const id of Object.keys(SOURCES)) {
    const s = sources[id];
    document.querySelector(`[data-name=${id}]`).textContent = s ? `${s.origin === 'picked' ? '★ ' : ''}${s.name}` : 'missing';
  }
  const sizes = await fileSizes(sources);
  renderSizes(sizes);
  await showPreview(true);
}

function renderSizes(sizes) {
  const rows = Object.entries(SOURCES).map(([id, s]) => ({ id, file: sizes[id]?.name ?? `${s.file} (missing)`, ...sizes[id] }));
  const best = (k) => Math.min(...rows.filter((r) => r[k]).map((r) => r[k]));
  const bRaw = best('raw'), bGz = best('gzip');
  $('#sizes').innerHTML = `<table><thead><tr><th>Source</th><th>File</th><th>Raw</th><th>Gzip</th></tr></thead><tbody>${
    rows.map((r) => `<tr><td>${r.id}</td><td>${r.file}</td>` +
      `<td class="${r.raw === bRaw ? 'best' : ''}">${r.raw ? kb(r.raw) : '–'}</td>` +
      `<td class="${r.gzip === bGz ? 'best' : ''}">${r.gzip ? kb(r.gzip) : '–'}</td></tr>`).join('')
  }</tbody></table>`;
}

// ---------- results ----------
function renderResults(report) {
  const byScenario = new Map();
  for (const r of report.results) byScenario.set(r.scenario, [...(byScenario.get(r.scenario) ?? []), r]);
  let html = `<table><thead><tr><th>Scenario</th><th>Format</th>${METRICS.map((m) => `<th>${m.label}</th>`).join('')}</tr></thead><tbody>`;
  for (const [scenario, rows] of byScenario) {
    const best = {};
    for (const m of METRICS) {
      const vals = rows.map((r) => r[m.key]).filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
      if (vals.length > 1) best[m.key] = m.better === 'low' ? Math.min(...vals) : Math.max(...vals);
    }
    rows.forEach((r, i) => {
      html += `<tr class="${i === 0 ? 'group' : ''}"><td>${i === 0 ? scenario : ''}</td><td>${r.label}</td>`;
      if (r.skipped) { html += `<td colspan="${METRICS.length}" class="skip">skipped: ${r.skipped}</td></tr>`; return; }
      for (const m of METRICS) {
        const v = r[m.key];
        const isBest = best[m.key] !== undefined && v !== null && Number(v.toFixed(m.digits)) === Number(best[m.key].toFixed(m.digits));
        html += `<td class="${isBest ? 'best' : ''}">${fmt(v, m.digits)}</td>`;
      }
      html += '</tr>';
    });
  }
  $('#results').innerHTML = html + '</tbody></table>';
  $('#export').hidden = false;
}

export function toCsv(report) {
  const head = ['scenario', 'format', ...METRICS.map((m) => m.key), 'skipped'];
  const lines = report.results.map((r) => [r.scenario, r.format, ...METRICS.map((m) => r[m.key] ?? ''), r.skipped ?? '']
    .map((v) => (typeof v === 'number' ? +v.toFixed(3) : `"${String(v).replace(/"/g, '""')}"`)).join(','));
  return [head.join(','), ...lines].join('\n');
}

$('#copy-csv').addEventListener('click', async () => {
  const csv = toCsv(lastReport);
  try {
    await navigator.clipboard.writeText(csv);
  } catch {
    // Plain http on a LAN phone is not a secure context, so no Clipboard API.
    const ta = Object.assign(document.createElement('textarea'), { value: csv });
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  status.textContent = 'CSV copied.';
});
$('#download-json').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(lastReport, null, 2)], { type: 'application/json' }));
  a.download = `animation-bench-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

async function runBench(cfg) {
  await showPreview(false);
  document.body.classList.add('running');
  try {
    lastReport = await run(cfg, { sources, stage, onProgress: (t) => { status.textContent = t; console.log('[bench]', t); } });
    renderResults(lastReport);
    status.textContent = 'Done.';
    return lastReport;
  } finally {
    document.body.classList.remove('running');
  }
}

$('#run').addEventListener('click', () => runBench(readConfig()));

// Entry point for the headless runner.
window.bench = {
  ready: (async () => {
    buildControls();
    sources = await loadDefaultSources();
    await refreshSources();
  })(),
  run: async (cfg) => { await showPreview(false); return runBench(cfg); },
  toCsv,
};

// Reads a run the collector saved (.run/observe/runs/<run>.ndjson) back as plain words (test harness only).
//   pnpm logs                     the latest run: did every reaction arrive, how fast, what went wrong, was it smooth,
//                                 and the last taps with their op_id (copy one for the next command)
//   pnpm logs <op_id>             one tap's story: every event of that op on both devices, in time order (a prefix is enough)
//   pnpm logs --html              the same summary as a page, every tap's story one click away, written to
//                                 .run/observe/<run>.html and opened (macOS; --no-open to only write it)
//   pnpm logs --run <id|file> …   another run;   pnpm logs --list   the saved runs
// Plain Node, no dependency. It only reads the file: events carry ids, counts and times, never a message body.
import { execFile } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RUNS = '.run/observe/runs';
const HTML_DIR = '.run/observe';
/** Fields every event has; left out of a story line so the line shows only what that event says. */
const ENVELOPE = new Set(['event_id', 'ts_client', 'schema_version', 'user_hash', 'device_id', 'session_id', 'proto_version',
  'run_id', 'ts_server', 'event', 'app_version']);
/** Events that mean something went wrong, with what to read them as. */
const PROBLEMS = {
  'react.diverged': 'the screen and the server disagreed on a message\'s reactions',
  'react.refused': 'the server refused a batch (status says why)',
  'react.resync_required': 'the server pruned log rows this device never saw: a full resync',
  'react.clear_mismatch': 'a clear did not match what the device held',
  'react.pending_corrupt': 'the saved outbox could not be read back',
  'react.pending_dropped_invalid': 'an outbox entry was invalid and dropped',
  'react.pending_save_failed': 'the outbox could not be saved (kept in memory only)',
  'react.part_write_failed': 'a downloaded react file could not be written to disk',
  'react.part_rejected': 'a downloaded react file failed its size/hash/shape check (reason)',
  'observe.refused': 'the collector refused a batch of these very logs',
};
/** Events that are worth a look but are normal on their own. */
const NOTES = {
  'react.part_missing': 'a react was drawn before its file was on the device (it then downloads; first sight only)',
  'react.part_skipped': 'a react file was not fetched again (why: blocked = it was rejected before)',
  'react.signal_skipped': 'a SIGNAL was folded into a pull already waiting, or the chat was off screen',
  'react.merged_away': 'a tap folded into a later tap on the same message before it was sent (not lost)',
  'react.coalesced': 'taps inside one 500 ms flush went out as one batch',
  'ws.disconnect': 'the socket dropped (reason)',
};

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const has = (name) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};

async function runFiles() {
  const names = (await readdir(RUNS).catch(() => [])).filter((n) => n.endsWith('.ndjson'));
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await stat(path.join(RUNS, n))).mtimeMs })));
  return withTime.sort((a, b) => a.t - b.t).map((x) => x.n);
}

async function pickRun(want) {
  if (want && want.endsWith('.ndjson') && (await stat(want).catch(() => null))) return want;
  const files = await runFiles();
  if (!files.length) throw new Error(`no runs under ${RUNS}: start the collector (pnpm observe) and use the app with observing on`);
  if (!want) return path.join(RUNS, files.at(-1));
  const hit = files.find((n) => n === `${want}.ndjson`) ?? files.findLast((n) => n.includes(want));
  if (!hit) throw new Error(`no run matches "${want}" (pnpm logs --list)`);
  return path.join(RUNS, hit);
}

async function load(file) {
  const out = [];
  for (const line of (await readFile(file, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn last line while the collector writes */ }
  }
  return out.sort((a, b) => (a.ts_client?.wall ?? 0) - (b.ts_client?.wall ?? 0));
}

// --- small helpers -------------------------------------------------------------------------------------------------
const wall = (e) => e.ts_client?.wall ?? 0;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : undefined; };
const max = (xs) => (xs.length ? Math.max(...xs) : undefined);
const ms = (v) => (v === undefined ? '-' : `${Math.round(v)} ms`);
const pad = (s, n) => String(s).padEnd(n);
const ok = (good) => (good ? '✔' : '✘');
const dur = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);

function deviceNames(events) {
  const ids = [...new Set(events.map((e) => e.device_id).filter(Boolean))];
  const names = new Map();
  ids.forEach((id, i) => names.set(id, `${String.fromCharCode(65 + i)} ${id.startsWith('electron') ? 'desktop' : id.startsWith('web') ? 'web' : ''} ${id.split('-')[1]?.slice(0, 4) ?? ''}`.replace(/\s+/g, ' ').trim()));
  return names;
}
const short = (names, id) => (id ? (names.get(id) ?? id).split(' ')[0] : '·');

/** A few distinct values of the fields that tell cases apart (key, reason, why…), so a count says what it was about. */
function detail(es) {
  const keys = ['reason', 'why', 'status', 'key'];
  const vals = [...new Set(es.map((e) => keys.filter((k) => e[k] !== undefined).map((k) => `${k}=${e[k]}`).join(' ')).filter(Boolean))];
  if (!vals.length) return '';
  return `${vals.slice(0, 6).join(', ')}${vals.length > 6 ? `, +${vals.length - 6}` : ''}`;
}

// --- the facts of a run (both the text and the page are drawn from these) ------------------------------------------
function facts(file, events) {
  const names = deviceNames(events);
  const devs = [...names.keys()];
  const of = (dev, ev) => events.filter((e) => e.device_id === dev && e.event === ev);

  // 1. Every tap: tapped → sent → server OK on this device, then received → matched on the others.
  const arrival = devs.filter((d) => of(d, 'react.tap').length).map((d) => {
    const tapped = of(d, 'react.tap').length;
    const sent = of(d, 'react.sent').reduce((n, e) => n + (e.n_ops ?? 1), 0);
    const acked = of(d, 'react.acked').filter((e) => e.status === 'OK').reduce((n, e) => n + (e.op_ids?.length ?? 1), 0);
    const merged = of(d, 'react.merged_away').length;
    const others = devs.filter((o) => o !== d).map((o) => ({ dev: short(names, o), received: of(o, 'react.signal_recv').length, matched: of(o, 'react.converged').length }));
    return { dev: short(names, d), tapped, sent, acked, merged, others, good: sent + merged === tapped && acked === sent };
  });
  const verify = events.filter((e) => e.event === 'react.verify');

  // 2. Speed: the parts of a tap's trip, median and worst.
  const lat = events.filter((e) => e.event === 'react.latency');
  const speed = [
    ['Tap → drawn on my screen', lat.map((e) => e.t_paint_optimistic - e.t_tap), 'what the user feels'],
    ['Tap → leaves the queue', lat.map((e) => e.t_enqueue - e.t_tap), 'the lane flushes every 500 ms'],
    ['Sent → server OK', lat.map((e) => e.t_ack - e.t_sent), 'network + server'],
    ['Tap → server confirmed on screen', lat.map((e) => e.t_paint_ack - e.t_tap), ''],
    ['Other device: SIGNAL → matched', events.filter((e) => e.event === 'react.converged').map((e) => e.converge_ms), ''],
  ];
  const pulls = events.filter((e) => e.event === 'react.pull_end');
  for (const r of new Set(pulls.map((e) => e.reason))) {
    const p = pulls.filter((e) => e.reason === r);
    const failed = p.filter((e) => e.status !== 'ok').length;
    speed.push([`Pull (${r}) x${p.length}${failed ? `, ${failed} failed` : ''}`, p.map((e) => e.ms), '']);
  }

  // 3. Problems and notes, counted, each with what it means.
  const count = (table) => Object.entries(table).map(([event, why]) => ({ event, why, es: events.filter((e) => e.event === event) }))
    .filter((x) => x.es.length).map(({ event, why, es }) => ({ event, why, n: es.length, detail: detail(es) }));
  const offline = events.filter((x) => x.event === 'offline.exit').map((e) => ({ dev: short(names, e.device_id), ms: e.duration, queued: e.queued_ops }));

  // 4. Smoothness: the page's own samples per device, and the process sampler (no device id).
  const smooth = devs.map((d) => {
    const p = of(d, 'perf.sample').filter((e) => e.fps !== undefined);
    if (!p.length) return undefined;
    return { dev: short(names, d), fps: median(p.map((e) => e.fps)), fpsMin: Math.min(...p.map((e) => e.fps_min ?? e.fps)),
      longTasks: p.reduce((n, e) => n + (e.long_tasks ?? 0), 0), lag: max(p.map((e) => e.loop_lag_ms ?? 0)), heap: max(p.map((e) => e.heap_mb ?? 0)) };
  }).filter(Boolean);
  const proc = events.filter((e) => e.event === 'perf.sample' && e.cpu);

  return {
    run: path.basename(file, '.ndjson'), n: events.length, span: (wall(events.at(-1)) - wall(events[0])) / 1000, start: wall(events[0]),
    devices: [...names.values()], arrival, verify: { n: verify.length, bad: verify.filter((e) => e.match === false).length }, speed,
    problems: count(PROBLEMS), notes: count(NOTES), offline, smooth,
    proc: proc.length ? { cpu: max(proc.map((e) => e.cpu.main)), footprint: max(proc.map((e) => e.footprint_mb ?? 0)) } : undefined,
    anims: events.filter((e) => e.event === 'anim.start').length, effects: events.filter((e) => e.event === 'react.effect_play').length,
    taps: events.filter((e) => e.event === 'react.tap').map((t) => ({ at: wall(t), dev: short(names, t.device_id), what: `${t.action} ${t.emoji_id}`, msg: t.msg_id, op: t.op_id })),
  };
}

function summary(f) {
  const lines = [];
  const say = (s = '') => lines.push(s);
  say(`Run ${f.run}   ${f.n} events over ${dur(f.span)}, started ${new Date(f.start).toLocaleString()}`);
  say(`Devices: ${f.devices.join(',  ')}`);
  say();
  say('1. Did every reaction arrive?');
  for (const a of f.arrival) {
    const others = a.others.map((o) => `${o.dev} received ${o.received}, matched ${o.matched}`).join('; ');
    say(`   ${ok(a.good)} ${a.dev} tapped ${a.tapped} → sent ${a.sent}${a.merged ? ` (+${a.merged} folded)` : ''} → server OK ${a.acked}   |   ${others}`);
  }
  say(`   ${ok(!f.verify.bad)} Screen checks (react.verify): ${f.verify.n} messages checked against the server, ${f.verify.bad} mismatched`);
  say('   (received/matched counts a SIGNAL per server batch, so it can be lower than taps when taps share a batch)');
  say();
  say('2. How fast?                           median     worst');
  for (const [label, xs, why] of f.speed) say(`   ${pad(label, 34)}${pad(ms(median(xs)), 11)}${pad(ms(max(xs)), 10)}${why}`);
  say();
  say('3. Did anything go wrong?');
  if (!f.problems.length) say('   ✔ No problem events.');
  for (const p of f.problems) say(`   ✘ ${p.event} x${p.n}: ${p.why}${p.detail ? `  [${p.detail}]` : ''}`);
  for (const p of f.notes) say(`   · ${p.event} x${p.n}: ${p.why}${p.detail ? `  [${p.detail}]` : ''}`);
  for (const o of f.offline) say(`   · ${o.dev} was offline ${ms(o.ms)}, ${o.queued} taps queued meanwhile`);
  say();
  say('4. Was the app smooth?');
  for (const s of f.smooth) say(`   ${s.dev} fps median ${s.fps}, lowest ${s.fpsMin}; long tasks ${s.longTasks}; main-thread lag worst ${ms(s.lag)}; JS heap up to ${s.heap} MB`);
  if (f.proc) say(`   Desktop process: CPU main worst ${f.proc.cpu}%, real memory (footprint) up to ${f.proc.footprint} MB`);
  say(`   ${f.anims} reaction animations played, ${f.effects} of them big effects (long press)`);
  say();
  const taps = f.taps.slice(-8);
  say(`5. Last ${taps.length} taps (pnpm logs <op_id> tells one's story; pnpm logs --html shows them all):`);
  for (const t of taps) say(`   ${new Date(t.at).toLocaleTimeString()}  ${t.dev}  ${pad(t.what, 18)} msg ${pad(t.msg, 5)} ${t.op}`);
  return lines.join('\n');
}

// --- one tap's story -----------------------------------------------------------------------------------------------
function storyOf(events, want) {
  const names = deviceNames(events);
  const tap = events.find((e) => e.event === 'react.tap' && e.op_id?.startsWith(want)) ?? events.find((e) => e.op_id?.startsWith(want));
  if (!tap) throw new Error(`no event with op_id starting "${want}" in this run (pnpm logs lists the last taps)`);
  const op = tap.op_id;
  const mine = (e) => e.op_id === op || (e.op_ids ?? []).includes(op) || e.batch_id === op;
  // The server's seq for this op (from the ACK) finds the other devices' SIGNAL and match for it.
  const ack = events.find((e) => e.event === 'react.acked' && (e.op_ids ?? []).includes(op));
  const seq = ack?.seqs?.find(([id]) => id === op)?.[1];
  const t0 = wall(tap);
  const hit = events.filter((e) => mine(e) || (seq !== undefined && e.seq === seq && e.device_id !== tap.device_id));
  const steps = hit.map((e) => ({
    at: wall(e) - t0, dev: short(names, e.device_id), event: e.event, meaning: meaning(e, tap),
    fields: Object.entries(e).filter(([k]) => !ENVELOPE.has(k) && !['op_id', 'op_ids', 'batch_id', 'conv_id', 'seqs', 'revs'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' '),
  }));
  const lat = hit.find((e) => e.event === 'react.latency');
  const conv = hit.find((e) => e.event === 'react.converged');
  const inShort = [];
  if (lat) {
    inShort.push(`drawn on my screen ${ms(lat.t_paint_optimistic - lat.t_tap)} after the tap; waited ${ms(lat.t_enqueue - lat.t_tap)} for the flush;`,
      `the server answered ${ms(lat.t_ack - lat.t_sent)} after it was sent.`);
  }
  if (conv) inShort.push(`${short(names, conv.device_id)} had it on screen ${ms(conv.converge_ms)} after its SIGNAL.`);
  return { title: `${short(names, tap.device_id)} ${tap.action} ${tap.emoji_id} on msg ${tap.msg_id} in conv ${tap.conv_id}`, op, steps, inShort, acked: Boolean(ack) };
}

function story(s) {
  const lines = [`${s.title}   op ${s.op}`, ''];
  for (const st of s.steps) {
    lines.push(`${pad(`+${st.at} ms`, 10)} ${st.dev}  ${pad(st.event, 18)} ${st.fields}`);
    lines.push(`${' '.repeat(14)}${st.meaning}`);
  }
  if (s.inShort.length) lines.push('', 'In short:', ...s.inShort.map((l) => `  ${l}`));
  if (!s.acked) lines.push('', '✘ No server ACK for this op in the run: it was never confirmed.');
  return lines.join('\n');
}

function meaning(e, tap) {
  switch (e.event) {
    case 'react.tap': return `the user tapped (${e.was_online ? 'online' : 'OFFLINE'}, ${e.queue_depth} in the queue)`;
    case 'react.sent': return `sent to the server in a batch of ${e.n_ops}${e.attempt > 1 ? `, retry #${e.attempt - 1}` : ''}`;
    case 'react.acked': return e.status === 'OK' ? 'the server saved it and gave it a seq' : `the server answered ${e.status}`;
    case 'react.latency': return 'the timings of this tap (ms since page start)';
    case 'react.merged_away': return 'folded into a later tap before it was sent';
    case 'react.signal_recv': return 'the other device heard about it (SIGNAL) and will pull';
    case 'react.converged': return 'the other device now shows the same reactions as the server';
    case 'react.effect_play': return 'the big effect played';
    default: return e.device_id === tap.device_id ? '' : '(other device)';
  }
}

// --- the page (same tokens as scripts/okr/report.html) -------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const chip = (good, yes, no) => `<span class="chip ${good ? 's-pass' : 's-fail'}">${esc(good ? yes : no)}</span>`;

function page(f, stories) {
  const allGood = f.arrival.every((a) => a.good) && !f.verify.bad && !f.problems.length;
  const lede = allGood
    ? 'Every reaction reached the server and the other device, and nothing went wrong.'
    : [f.arrival.some((a) => !a.good) && 'Some taps did not make the whole trip.',
      f.verify.bad && `${f.verify.bad} screen check(s) disagreed with the server.`,
      f.problems.length && `${f.problems.reduce((n, p) => n + p.n, 0)} problem event(s), see section 3.`].filter(Boolean).join(' ');
  const arrival = f.arrival.map((a) => `<tr><td class="kr">${esc(a.dev)}</td><td>${chip(a.good, 'all arrived', 'gap')}</td>
    <td><span class="num">${a.tapped}</span> tapped → <span class="num">${a.sent}</span> sent${a.merged ? ` (+${a.merged} folded)` : ''} → <span class="num ${a.acked === a.sent ? 'ok' : 'bad'}">${a.acked}</span> server OK</td>
    <td>${a.others.map((o) => `${esc(o.dev)}: received <span class="num">${o.received}</span>, matched <span class="num">${o.matched}</span>`).join('<br>')}</td></tr>`).join('');
  const speed = f.speed.map(([label, xs, why]) => `<tr><td>${esc(label)}</td><td class="r num">${ms(median(xs))}</td><td class="r num">${ms(max(xs))}</td><td class="muted">${esc(why)}</td></tr>`).join('');
  const issues = [
    ...f.problems.map((p) => `<li class="bad"><span class="chip s-fail">problem</span> <code>${esc(p.event)}</code> ×${p.n}: ${esc(p.why)}${p.detail ? ` <span class="muted">[${esc(p.detail)}]</span>` : ''}</li>`),
    ...f.notes.map((p) => `<li><span class="chip s-none">note</span> <code>${esc(p.event)}</code> ×${p.n}: ${esc(p.why)}${p.detail ? ` <span class="muted">[${esc(p.detail)}]</span>` : ''}</li>`),
    ...f.offline.map((o) => `<li><span class="chip s-none">note</span> ${esc(o.dev)} was offline ${ms(o.ms)}, ${o.queued} taps queued meanwhile</li>`),
  ].join('') || '<li><span class="chip s-pass">clean</span> No problem events.</li>';
  const cards = f.smooth.map((s) => `<div class="panel card"><div class="label">Device ${esc(s.dev)}</div>
    <div class="line"><span class="big">${s.fps}</span><span class="was">fps median, lowest ${s.fpsMin}</span></div>
    <div class="bar">long tasks ${s.longTasks} · main-thread lag worst ${ms(s.lag)} · JS heap up to ${s.heap} MB</div></div>`).join('')
    + (f.proc ? `<div class="panel card"><div class="label">Desktop process</div><div class="line"><span class="big">${f.proc.cpu}%</span><span class="was">CPU main, worst</span></div>
    <div class="bar">real memory (footprint) up to ${f.proc.footprint} MB</div></div>` : '');
  const taps = f.taps.map((t, i) => {
    const s = stories[i];
    const steps = s.steps.map((st) => `<tr><td class="r num">+${st.at} ms</td><td>${esc(st.dev)}</td><td><code>${esc(st.event)}</code><div class="muted">${esc(st.meaning)}</div></td><td class="fields"><code>${esc(st.fields)}</code></td></tr>`).join('');
    return `<details class="panel tap"><summary><span class="muted">${esc(new Date(t.at).toLocaleTimeString())}</span> <b>${esc(t.dev)}</b> ${esc(t.what)} · msg ${esc(t.msg)} ${s.acked ? '' : chip(false, '', 'no ACK')}<code class="op">${esc(t.op)}</code></summary>
      ${s.inShort.length ? `<p class="short">${esc(s.inShort.join(' '))}</p>` : ''}
      <div class="grid-wrap"><table class="matrix steps">${steps}</table></div></details>`;
  }).join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Run Log ${esc(f.run)}</title>
<style>
:root {
  --bg: #f5f6f8; --surface: #ffffff; --ink: #161a21; --ink-2: #4a5261; --ink-3: #788090; --line: #e2e5eb;
  --ok: #17803d; --ok-bg: #e3f4e8; --bad: #c4291c; --bad-bg: #fbe6e3; --none-bg: #eef0f3;
  --f-disp: "Barlow Condensed", "Arial Narrow", sans-serif;
  --f-body: "Source Sans 3", system-ui, -apple-system, "Segoe UI", sans-serif;
  --f-mono: "JetBrains Mono", ui-monospace, Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #0f1216; --surface: #171b21; --ink: #e8ebf0; --ink-2: #b2b9c5; --ink-3: #848c99; --line: #2a3039;
  --ok: #5cc887; --ok-bg: #163222; --bad: #ff7a6b; --bad-bg: #3a1a17; --none-bg: #222830; color-scheme: dark; } }
:root[data-theme="dark"] {
  --bg: #0f1216; --surface: #171b21; --ink: #e8ebf0; --ink-2: #b2b9c5; --ink-3: #848c99; --line: #2a3039;
  --ok: #5cc887; --ok-bg: #163222; --bad: #ff7a6b; --bad-bg: #3a1a17; --none-bg: #222830; color-scheme: dark; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 400 15px/1.55 var(--f-body); }
.wrap { max-width: 1000px; margin: 0 auto; padding: 28px 16px 64px; display: grid; gap: 32px; }
h1, h2 { font-family: var(--f-disp); font-weight: 600; letter-spacing: .01em; margin: 0; }
h1 { font-size: 40px; line-height: 1.05; word-break: break-word; } h2 { font-size: 26px; line-height: 1.15; }
p { margin: 0; max-width: 70ch; }
code { font-family: var(--f-mono); font-size: .86em; }
.eyebrow { font: 600 12px/16px var(--f-body); letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3); }
.muted { color: var(--ink-3); font-size: 13px; }
header { display: grid; gap: 10px; }
.meta { display: flex; flex-wrap: wrap; gap: 6px 16px; color: var(--ink-2); font-size: 13px; }
.lede { font-size: 17px; line-height: 1.6; }
.num { font-family: var(--f-disp); font-weight: 600; font-size: 1.12em; font-variant-numeric: tabular-nums; }
.num.ok { color: var(--ok); } .num.bad { color: var(--bad); }
section { display: grid; gap: 14px; min-width: 0; }
[hidden] { display: none !important; }
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
.chip { display: inline-flex; align-items: center; gap: 6px; height: 22px; padding: 0 10px; border-radius: 999px; font: 600 12px/1 var(--f-body); white-space: nowrap; vertical-align: middle; }
.chip::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.s-pass { background: var(--ok-bg); color: var(--ok); } .s-fail { background: var(--bad-bg); color: var(--bad); } .s-none { background: var(--none-bg); color: var(--ink-3); }
.grid-wrap { overflow-x: auto; }
table.matrix { border-collapse: collapse; width: 100%; font-size: 14px; }
.matrix th, .matrix td { padding: 10px 14px; text-align: left; border-bottom: 1px solid var(--line); vertical-align: top; }
.matrix tr:last-child td { border-bottom: 0; }
.matrix th { font: 600 12px/16px var(--f-body); letter-spacing: .06em; text-transform: uppercase; color: var(--ink-3); }
.matrix td.kr { font-family: var(--f-disp); font-weight: 600; font-size: 18px; }
.matrix .r { text-align: right; white-space: nowrap; }
ul.issues { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
ul.issues li { padding: 12px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
ul.issues li.bad { border-color: var(--bad); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
.card { padding: 16px; display: grid; gap: 8px; align-content: start; }
.card .label { font-size: 13px; color: var(--ink-2); }
.card .line { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.card .big { font: 600 30px/1 var(--f-disp); font-variant-numeric: tabular-nums; }
.card .was, .card .bar { color: var(--ink-3); font-size: 13px; }
.taps { display: grid; gap: 8px; }
details.tap summary { cursor: pointer; padding: 10px 14px; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
details.tap summary .op { color: var(--ink-3); margin-left: auto; word-break: break-all; }
details.tap[open] summary { border-bottom: 1px solid var(--line); }
details.tap .short { padding: 12px 14px 0; color: var(--ink-2); }
.steps td.fields code { color: var(--ink-3); word-break: break-all; }
input.find { font: inherit; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); width: 100%; box-sizing: border-box; }
</style></head>
<body><div class="wrap">
<header>
  <div class="eyebrow">Reaction run log</div>
  <h1>${esc(f.run)}</h1>
  <div class="meta"><span>${esc(new Date(f.start).toLocaleString())}</span><span>${dur(f.span)}</span><span>${f.n} events</span><span>Devices: ${esc(f.devices.join(', '))}</span></div>
  <p class="lede">${allGood ? chip(true, 'all good', '') : chip(false, '', 'look here')} ${esc(lede)}</p>
</header>

<section><h2>1. Did every reaction arrive?</h2>
  <div class="panel grid-wrap"><table class="matrix"><tr><th>Tapped on</th><th></th><th>This device</th><th>Other devices</th></tr>${arrival}</table></div>
  <p>${chip(!f.verify.bad, 'screens match', 'mismatch')} <span class="num">${f.verify.n}</span> messages checked against the server, <span class="num ${f.verify.bad ? 'bad' : 'ok'}">${f.verify.bad}</span> mismatched.</p>
  <p class="muted">Received/matched counts a SIGNAL per server batch, so it can be lower than taps when taps share a batch.</p>
</section>

<section><h2>2. How fast?</h2>
  <div class="panel grid-wrap"><table class="matrix"><tr><th>Step</th><th class="r">Median</th><th class="r">Worst</th><th></th></tr>${speed}</table></div>
</section>

<section><h2>3. Did anything go wrong?</h2><ul class="issues">${issues}</ul></section>

<section><h2>4. Was the app smooth?</h2>
  <div class="cards">${cards}</div>
  <p class="muted">${f.anims} reaction animations played, ${f.effects} of them big effects (long press).</p>
</section>

<section><h2>5. Every tap (${f.taps.length})</h2>
  <p class="muted">Click a tap to see its story on both devices. Type an emoji, device letter or part of an op id to filter.</p>
  <input class="find" type="search" placeholder="Filter taps…" oninput="const q=this.value.toLowerCase();for(const d of document.querySelectorAll('details.tap'))d.hidden=!d.querySelector('summary').textContent.toLowerCase().includes(q)">
  <div class="taps">${taps}</div>
</section>
</div></body></html>
`;
}

// --- main ----------------------------------------------------------------------------------------------------------
try {
  if (has('--list')) {
    for (const n of await runFiles()) console.log(path.basename(n, '.ndjson'));
  } else {
    const file = await pickRun(flag('--run'));
    const html = has('--html');
    const noOpen = has('--no-open');
    const events = await load(file);
    if (html) {
      const f = facts(file, events);
      const out = path.join(HTML_DIR, `${f.run}.html`);
      await writeFile(out, page(f, f.taps.map((t) => storyOf(events, t.op))));
      console.log(`logs: ${path.resolve(out)}`);
      if (!noOpen && process.platform === 'darwin') execFile('open', [out]);
    } else {
      console.log(args[0] ? story(storyOf(events, args[0])) : summary(facts(file, events)));
    }
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

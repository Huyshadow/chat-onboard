// The OKR ledger: every reaction tap of a run, followed from the tap to the commit to each device's paint, from the event stream.
//   tap       react.tap {op_id, msg_id}                       (client)
//   merged    react.merged_away {op_id}                        (client: the lane folded the op into a later one before sending, so it has no ACK)
//   ACK       react.acked {op_ids, status, revs: [msg, rev][]} (client, from the CS's REACT_ACK_BATCH)
//             v11 also sends seqs: [op_id, seq][] for exact per-op attribution.
//   commit    react.applied {trace_id, msgs: "msg:rev,...", replayed}  (core log line; its trace_id joins the CS's react.batch {trace_id, ops};
//             `replayed` names the ops that line only answered from an earlier commit, at the message's current rev)
//   row      react.logged {msg_id, seq}                      (core after commit, including no-op clears)
//   SIGNAL    react.signal_recv {conv_id, rev}                 (each other device; the chat's log seq, no message)
//   diverged  react.diverged {msg_id, local_rev, server_rev}  (client: a verify mismatch still there after its deadline; see react-pull.ts)
//   paint     react.converged {conv_id, rev, converge_ms}      (the same device), or react.signal_skipped {conv_id, rev, reason} when no
//             pull was owed: rev_held (its cursor was already there), throttled (folded into a newer SIGNAL), chat_closed, answer_older,
//             pull_forbidden, no_commit_time
// Protocol v11 (react log): `rev` in these events is the log seq of the row (the client's ACK `seqs`, SIGNAL `seq`, and the core's
// react.applied pairs all carry it under the old name), so the joins below are unchanged.
// `(msg, rev)` identifies a commit exactly, so an op joins to its rows through the ACK's revs. A SIGNAL is per chat ({conv, seq}), so
// it joins to its paint on (device, conv, rev): the pull that brought the chat's cursor to that seq. The core's react.applied line names msg:rev pairs, not op ids; op ids reach it through the batch's trace_id.
// Reads .run/observe/runs/<run_id>.ndjson (client events, written by scripts/observe/collector.mjs) and the backend text logs the live
// stack wrote for the run (.run/okr-runs/<run_id>/backend/*.log, kept by okr_live; else .run/live/ui-*.log). Plain Node, no dependency.
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** A device that was signalled and has not painted that rev by this long after the commit is "never converged". */
export const CONVERGE_WINDOW_MS = 6000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const deviceOf = (e) => String(e.device_id ?? e.session_id ?? '');
const opsOf = (v) => (Array.isArray(v) ? v.map(String) : String(v ?? '').split(',')).filter((s) => s !== '' && !s.startsWith('+'));
/** "7:4,8:1" or [[7,4],[8,1]] to [[7,4],[8,1]]. */
const pairsOf = (v) =>
  (Array.isArray(v) ? v : String(v ?? '').split(',').filter(Boolean).map((p) => p.split(':').map(Number)))
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
const ok = (e) => e.status === undefined || e.status === 'OK';

// Nearest rank (p in (0, 100]). Infinity sorts last, so a never-converged sample is the slowest.
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1];
}

/** @param {ReadonlyArray<Record<string, unknown>>} events client events and parsed backend lines, in any order */
export function reconcile(events) {
  const mergedAway = new Set(); // ops the lane folded into a later op before sending (A4): never sent, by design
  const taps = new Map(); // op -> msg (null when the message had no server id yet)
  const acks = new Map(); // op -> [[msg, rev]] of its OK ACKs
  const batchOps = new Map(); // trace -> Set(op)
  const commits = new Map(); // trace -> Map(msg -> Set(rev))
  const committed = new Set(); // "msg:rev" of every OK react.applied row
  const replayedIn = new Map(); // trace -> Set(op) the core answered from an earlier commit (its `replayed` field)
  let backendLines = 0;
  const signals = new Map(); // "device|conv|rev" -> {conv, rev, device}
  const painted = new Map(); // "device|msg" -> [{rev, ms}]
  const held = new Set(); // "device|msg|rev" the device already had or folded into a newer rev
  const diverged = new Map(); // "device|msg|server_rev" -> {device, msg, local_rev, server_rev}

  for (const e of events) {
    switch (e.event) {
      case 'react.tap':
        if (typeof e.op_id === 'string' && !taps.has(e.op_id)) taps.set(e.op_id, num(e.msg_id) ?? null);
        break;
      case 'react.merged_away':
        if (typeof e.op_id === 'string') mergedAway.add(e.op_id);
        break;
      case 'react.acked': {
        if (!ok(e)) break;
        const revs = pairsOf(e.revs);
        const seqs = Array.isArray(e.seqs) ? new Map(e.seqs.filter(Array.isArray)) : null;
        for (const op of opsOf(e.op_ids)) {
          const own = seqs ? revs.filter(([, seq]) => seq === seqs.get(op)) : revs;
          acks.set(op, [...(acks.get(op) ?? []), ...own]);
        }
        break;
      }
      case 'react.batch': {
        const t = String(e.trace_id ?? '');
        if (!t) break;
        const set = batchOps.get(t) ?? new Set();
        for (const op of opsOf(e.ops)) set.add(op);
        batchOps.set(t, set);
        break;
      }
      case 'react.applied': {
        if (!ok(e)) break;
        backendLines += 1;
        const t = String(e.trace_id ?? '');
        const byMsg = commits.get(t) ?? new Map();
        replayedIn.set(t, new Set([...(replayedIn.get(t) ?? []), ...opsOf(e.replayed)]));
        for (const [m, r] of pairsOf(e.msgs)) {
          committed.add(`${m}:${r}`);
          byMsg.set(m, (byMsg.get(m) ?? new Set()).add(r));
        }
        commits.set(t, byMsg);
        break;
      }
      case 'react.logged': {
        const msg = num(e.msg_id), seq = num(e.seq);
        if (msg !== undefined && seq !== undefined) committed.add(`${msg}:${seq}`);
        break;
      }
      case 'react.signal_recv': {
        const conv = num(e.conv_id), rev = num(e.rev);
        if (conv !== undefined && rev !== undefined) signals.set(`${deviceOf(e)}|${conv}|${rev}`, { conv, rev, device: deviceOf(e) });
        break;
      }
      case 'react.converged': {
        const conv = num(e.conv_id), rev = num(e.rev), ms = num(e.converge_ms);
        if (conv === undefined || rev === undefined || ms === undefined) break;
        const k = `${deviceOf(e)}|${conv}`;
        painted.set(k, [...(painted.get(k) ?? []), { rev, ms }]);
        break;
      }
      case 'react.diverged': {
        const msg = num(e.msg_id), local = num(e.local_rev), server = num(e.server_rev);
        if (msg === undefined || local === undefined || server === undefined) break;
        const k = `${deviceOf(e)}|${msg}|${server}`;
        if (!diverged.has(k)) diverged.set(k, { device: deviceOf(e), msg, local_rev: local, server_rev: server });
        break;
      }
      case 'react.signal_skipped': {
        const conv = num(e.conv_id), rev = num(e.rev);
        if (conv !== undefined && rev !== undefined) held.add(`${deviceOf(e)}|${conv}|${rev}`);
        break;
      }
      default:
    }
  }

  // The message an op reacts to: the tap's, else the only one its ACK named (a tap on a message that had no server id yet).
  const msgOf = (op) => {
    const m = taps.get(op);
    if (m !== undefined && m !== null) return m;
    const revs = acks.get(op) ?? [];
    return new Set(revs.map((p) => p[0])).size === 1 ? revs[0][0] : null;
  };

  const lost = [];
  let applied = 0;
  for (const op of taps.keys()) {
    const revs = acks.get(op);
    if (!revs) { if (!mergedAway.has(op)) lost.push(op); continue; } // no OK ACK (an op the merge dropped has none, and is not lost)
    const msg = msgOf(op);
    const mine = msg === null ? [] : revs.filter((p) => p[0] === msg);
    if (mine.length === 0) continue; // acked, but the commit names no row for it: a rejected op, nothing to follow
    if (backendLines === 0 || mine.some(([m, r]) => committed.has(`${m}:${r}`))) applied += 1;
    else lost.push(op); // acked at a rev no core line wrote
  }

  // Doubled: one op, committed at two revs of its message. A resend of an applied op is answered from the message's CURRENT state, so
  // its line can name a later rev (another device moved the message on); the core lists such ops in `replayed`, and those lines are
  // not commits of that op. Lines without the field (an older core) are all taken as commits, as before.
  const opRevs = new Map(); // op -> Set(rev)
  for (const [trace, ops] of batchOps) {
    const byMsg = commits.get(trace);
    if (!byMsg) continue;
    for (const op of ops) {
      if (!taps.has(op) || replayedIn.get(trace)?.has(op)) continue;
      const msg = msgOf(op) ?? (byMsg.size === 1 ? [...byMsg.keys()][0] : null);
      if (msg === null || !byMsg.has(msg)) continue;
      const set = opRevs.get(op) ?? new Set();
      for (const r of byMsg.get(msg)) set.add(r);
      opRevs.set(op, set);
    }
  }
  const doubled = [...opRevs].filter(([, revs]) => revs.size > 1).map(([op]) => op);

  // Convergence: each signalled device owes a paint of that rev (or a newer one) within the window.
  const neverConverged = [];
  const samples = [];
  for (const [key, s] of signals) {
    if (held.has(key)) continue; // it already held the rev, or folded it into a newer one: no pull was owed
    const paints = (painted.get(`${s.device}|${s.conv}`) ?? []).filter((p) => p.rev >= s.rev && p.ms <= CONVERGE_WINDOW_MS);
    if (paints.length === 0) {
      neverConverged.push([s.conv, s.rev]);
      samples.push(Infinity); // still in the denominator: dropping it would make the tail look better than it is
    } else samples.push(Math.min(...paints.map((p) => p.ms)));
  }
  samples.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    taps: taps.size,
    applied,
    lost,
    doubled,
    neverConverged,
    diverged: [...diverged.values()],
    convergeP: { p50: percentile(samples, 50), p95: percentile(samples, 95), p99: percentile(samples, 99) },
    backendLines,
  };
}

// Keys that stay text even when they look like a number (a trace id made of digits only).
const TEXT_KEYS = new Set(['time', 'level', 'msg', 'node', 'role', 'trace_id', 'ops', 'msgs', 'replayed', 'status', 'bucket', 'user_hash']);

/** One line of the backend's text logger (`time=… level=DEBUG msg=react.applied key=value …`); only react.* lines are kept. */
export function parseSlogLine(line) {
  const out = {};
  for (const m of line.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g)) {
    let v = m[2];
    if (m[1] === 'msg' && out.msg === 'react.logged') {
      out.msg_id = Number(v);
      continue;
    }
    if (v.startsWith('"')) {
      try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
    } else if (!TEXT_KEYS.has(m[1]) && /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v))) v = Number(v);
    out[m[1]] = v;
  }
  if (typeof out.msg !== 'string' || !out.msg.startsWith('react.')) return undefined;
  const { msg, ...rest } = out;
  return { ...rest, event: msg };
}

/** The run to read when the caller names none: OKR_RUN_ID, else the run .run/kr1 points to (the latest one). */
export function currentRunId() {
  if (process.env.OKR_RUN_ID) return process.env.OKR_RUN_ID;
  try {
    return path.basename(path.dirname(readlinkSync('.run/kr1')));
  } catch {
    return undefined;
  }
}

function readLines(file, parse) {
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const v = parse(line);
    if (v) out.push(v);
  }
  return out;
}

/** The client events of a run and the backend lines of the same run. `files` says what was read (an absent file is not an error). */
export function loadEvents(runId, opts = {}) {
  const observeDir = opts.observeDir ?? '.run/observe';
  const events = [];
  const files = [];
  const client = path.join(observeDir, 'runs', `${runId}.ndjson`);
  const logs = opts.backendLogs ?? backendLogs(runId);
  if (existsSync(client)) {
    files.push(client);
    events.push(...readLines(client, (l) => { try { const v = JSON.parse(l); return v && typeof v.event === 'string' ? v : undefined; } catch { return undefined; } }));
  }
  for (const f of logs) {
    if (!existsSync(f)) continue;
    files.push(f);
    events.push(...readLines(f, parseSlogLine));
  }
  return { events, files };
}

// okr_live copies .run/live/ui-*.log here after each live KR (the next KR's stack truncates them); a hand run reads the live folder.
function backendLogs(runId) {
  const kept = path.join('.run', 'okr-runs', runId, 'backend');
  if (existsSync(kept)) {
    const found = readdirSync(kept).filter((f) => f.endsWith('.log')).sort().map((f) => path.join(kept, f));
    if (found.length > 0) return found;
  }
  return ['.run/live/ui-cs.log', '.run/live/ui-core.log'];
}

export function ledgerLine(l) {
  return `lost ${l.lost.length} · doubled ${l.doubled.length} · never converged ${l.neverConverged.length} · diverged ${l.diverged.length}`;
}

const main = () => {
  const runId = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? currentRunId();
  if (!runId) { process.stderr.write('ledger: no run id (pass one, or set OKR_RUN_ID)\n'); process.exit(2); }
  const { events, files } = loadEvents(runId);
  const l = reconcile(events);
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ runId, files, ...l, convergeP: Object.fromEntries(Object.entries(l.convergeP).map(([k, v]) => [k, v === Infinity ? 'never' : v])) }, null, 2)}\n`);
  else process.stdout.write(`${ledgerLine(l)}\n`);
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

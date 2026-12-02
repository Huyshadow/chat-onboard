// The observe collector (test harness only): a local Node process the app's sink POSTs its events to.
//   POST /events   NDJSON body, one event per line (the envelope of src/shared/observe/event.ts). 204 when taken.
//   GET  /stream   Server-Sent Events: every event, as it arrives (the last RING events first, so a late page is not empty).
//   GET  /metrics  Prometheus text: the latest perf gauges per device and the tap-to-paint histogram.
//   GET  /         the live page (live.html).
// Every event is also appended to <dir>/runs/<run_id>.ndjson (no run_id: adhoc.ndjson), so a run can be read back after.
// Plain `node:http`, no dependency. It binds 127.0.0.1 only and never reads a message body: events carry ids, counts and times.
import http from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PORT = 7090;
export const DEFAULT_DIR = '.run/observe';
/** Largest POST body taken (a 200-event batch is about 100 KB). */
const MAX_BODY = 4 * 1024 * 1024;
/** Events kept for a page that connects late. */
const RING = 500;
/** `chat_client_tap_to_paint_ms_bucket{le}` bounds, ms. */
export const TAP_BUCKETS = [8, 16, 33, 50, 100, 200, 500, 1000];

// The web client runs on another local port, and the desktop window on app://deskflow: these origins may POST.
const ORIGIN_OK = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|app:\/\/deskflow)$/;
const RUN_ID_OK = /^[A-Za-z0-9._-]{1,80}$/;

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The collector's view of the stream, as gauges per device. Pure, so /metrics is a function of the events seen. */
export function createMetrics() {
  const devices = new Map();
  const tap = { buckets: TAP_BUCKETS.map(() => 0), inf: 0, sum: 0, count: 0 };
  const device = (id) => {
    let d = devices.get(id);
    if (!d) devices.set(id, (d = { cpu: new Map(), react_q: new Map(), send_q: new Map() }));
    return d;
  };
  return {
    add(ev) {
      if (!ev || typeof ev !== 'object') return;
      const d = device(typeof ev.device_id === 'string' && ev.device_id ? ev.device_id : 'unknown');
      if (ev.event === 'perf.sample') {
        // A desktop device posts two partial samples a second (main: CPU/GPU/mem; renderer: the rest): each gauge keeps its last value.
        for (const k of ['fps', 'fps_min', 'heap_mb', 'mem_mb', 'gpu_util']) if (num(ev[k]) !== undefined) d[k] = ev[k];
        if (ev.cpu && typeof ev.cpu === 'object') for (const [proc, v] of Object.entries(ev.cpu)) if (num(v) !== undefined) d.cpu.set(proc, v);
        for (const q of ['react_q', 'send_q']) {
          const src = ev[q];
          if (!src || typeof src !== 'object') continue;
          for (const state of ['pending', 'inflight']) if (num(src[state]) !== undefined) d[q].set(state, src[state]);
        }
      }
      const ms = ev.event === 'ui.click' ? num(ev.tap_to_paint_ms) : undefined;
      if (ms !== undefined) {
        TAP_BUCKETS.forEach((le, i) => { if (ms <= le) tap.buckets[i] += 1; });
        tap.inf += 1; tap.sum += ms; tap.count += 1;
      }
    },
    text() {
      const out = [];
      const gauge = (name, help, rows) => {
        if (rows.length === 0) return;
        out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...rows);
      };
      const each = (pick) => [...devices].flatMap(([id, d]) => pick(id, d));
      gauge('chat_client_fps', 'Frames per second of the page, last 1 s window.',
        each((id, d) => (d.fps === undefined ? [] : [`chat_client_fps{device="${esc(id)}"} ${d.fps}`])));
      gauge('chat_client_cpu_percent', 'CPU percent by Electron process kind (desktop only).',
        each((id, d) => [...d.cpu].map(([proc, v]) => `chat_client_cpu_percent{device="${esc(id)}",proc="${esc(proc)}"} ${v}`)));
      gauge('chat_client_heap_mb', 'JS heap of the page, MB (when the browser exposes it).',
        each((id, d) => (d.heap_mb === undefined ? [] : [`chat_client_heap_mb{device="${esc(id)}"} ${d.heap_mb}`])));
      gauge('chat_client_react_queue', 'Reaction ops on this device: pending (not sent) and inflight (sent, not ACKed).',
        each((id, d) => [...d.react_q].map(([state, v]) => `chat_client_react_queue{device="${esc(id)}",state="${state}"} ${v}`)));
      gauge('chat_client_send_queue', 'Messages on this device: pending (not sent) and inflight (handed to the engine).',
        each((id, d) => [...d.send_q].map(([state, v]) => `chat_client_send_queue{device="${esc(id)}",state="${state}"} ${v}`)));
      gauge('chat_client_mem_mb', 'Working set of the app, MB (desktop only).',
        each((id, d) => (d.mem_mb === undefined ? [] : [`chat_client_mem_mb{device="${esc(id)}"} ${d.mem_mb}`])));
      gauge('chat_client_gpu_percent', 'GPU utilisation percent (macOS desktop only).',
        each((id, d) => (d.gpu_util === undefined ? [] : [`chat_client_gpu_percent{device="${esc(id)}"} ${d.gpu_util}`])));
      if (tap.count > 0) {
        out.push('# HELP chat_client_tap_to_paint_ms Reaction tap to next paint, ms.', '# TYPE chat_client_tap_to_paint_ms histogram');
        TAP_BUCKETS.forEach((le, i) => out.push(`chat_client_tap_to_paint_ms_bucket{le="${le}"} ${tap.buckets[i]}`));
        out.push(`chat_client_tap_to_paint_ms_bucket{le="+Inf"} ${tap.inf}`, `chat_client_tap_to_paint_ms_sum ${tap.sum}`, `chat_client_tap_to_paint_ms_count ${tap.count}`);
      }
      return `${out.join('\n')}\n`;
    },
  };
}

/** Starts the collector. `port: 0` takes a free port (tests). Resolves once it listens. */
export async function startCollector({ port = DEFAULT_PORT, dir = DEFAULT_DIR, host = '127.0.0.1' } = {}) {
  const runsDir = path.join(dir, 'runs');
  await mkdir(runsDir, { recursive: true });
  const metrics = createMetrics();
  const ring = [];
  const streams = new Set();
  // One append chain per file: lines of one run never interleave, and `close()` waits for them.
  let writing = Promise.resolve();
  const append = (file, text) => { writing = writing.then(() => appendFile(file, text)).catch(() => undefined); };

  const cors = (req, res) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && ORIGIN_OK.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
  };

  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function take(text) {
    const byRun = new Map();
    let taken = 0;
    let bad = 0;
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let ev;
      try { ev = JSON.parse(line); } catch { bad += 1; continue; }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev) || typeof ev.event !== 'string') { bad += 1; continue; }
      // The collector's clock: the envelope's ts_server is never set by the client.
      ev.ts_server = Date.now();
      const run = typeof ev.run_id === 'string' && RUN_ID_OK.test(ev.run_id) ? ev.run_id : 'adhoc';
      byRun.set(run, `${byRun.get(run) ?? ''}${JSON.stringify(ev)}\n`);
      metrics.add(ev);
      ring.push(ev);
      if (ring.length > RING) ring.shift();
      const frame = `data: ${JSON.stringify(ev)}\n\n`;
      for (const s of streams) s.write(frame);
      taken += 1;
    }
    for (const [run, lines] of byRun) append(path.join(runsDir, `${run}.ndjson`), lines);
    return { taken, bad };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      cors(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '600' });
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname === '/events') {
        take(await body(req));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': observe stream\n\n');
        for (const ev of ring) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/metrics') {
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(metrics.text());
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(await readFile(path.join(HERE, 'live.html')));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? err.status : 500;
      if (!res.headersSent) res.writeHead(status);
      res.end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const addr = server.address();
  return {
    url: `http://${host}:${addr.port}`,
    dir,
    async close() {
      for (const s of streams) s.end();
      streams.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await writing;
    },
  };
}

// `node scripts/observe/collector.mjs` (pnpm observe): runs until killed.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.CHAT_OBSERVE_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('CHAT_OBSERVE_PORT must be 0-65535.');
  const dir = process.env.CHAT_OBSERVE_DIR ?? DEFAULT_DIR;
  const c = await startCollector({ port, dir });
  process.stdout.write(`observe collector: ${c.url}  (live page at /, runs in ${path.join(dir, 'runs')})\n`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void c.close().then(() => process.exit(0)); });
}

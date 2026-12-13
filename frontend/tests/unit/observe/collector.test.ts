import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMetrics, startCollector } from '../../../scripts/observe/collector.mjs';

const ev = (event: string, fields: Record<string, unknown> = {}) => ({ event_id: crypto.randomUUID(), schema_version: 1, ts_client: { wall: Date.now(), mono: 1 }, ...fields, event });
const ndjson = (events: object[]) => `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;

/** Reads an SSE response until `n` data frames arrived; the stream is left open for the caller to cancel. */
async function sse(url: string, n: number): Promise<{ events: Record<string, unknown>[]; cancel(): void; ready: Promise<void> }> {
  const ctl = new AbortController();
  const res = await fetch(url, { signal: ctl.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const events: Record<string, unknown>[] = [];
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((r) => { resolveReady = r; });
  void (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    resolveReady();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += dec.decode(value);
        let at: number;
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, at);
          buf = buf.slice(at + 2);
          if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)) as Record<string, unknown>);
        }
        if (events.length >= n) return;
      }
    } catch { /* aborted */ }
  })();
  return { events, cancel: () => ctl.abort(), ready };
}

async function until<T>(read: () => T | undefined, ms = 2000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = read();
    if (v !== undefined) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('observe collector', () => {
  let dir: string;
  let stop: (() => Promise<void>) | undefined;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'observe-')); });
  afterEach(async () => { await stop?.(); stop = undefined; await rm(dir, { recursive: true, force: true }); });
  const start = async () => {
    const c = await startCollector({ port: 0, dir });
    stop = () => c.close();
    return c;
  };

  it('two POSTed events reach /stream, show in /metrics and make a 2-line NDJSON file', async () => {
    const c = await start();
    const stream = await sse(`${c.url}/stream`, 2);
    await stream.ready;
    const a = ev('perf.sample', { device_id: 'desktop-alice', run_id: 'r1', fps: 59, heap_mb: 80, cpu: { main: 3, renderer: 12 }, react_q: { pending: 1, inflight: 2 }, send_q: { pending: 0, cap: 50, inflight: 0 } });
    const b = ev('ui.click', { device_id: 'desktop-alice', run_id: 'r1', target: 'react.bar', tap_to_paint_ms: 20 });
    const res = await fetch(`${c.url}/events`, { method: 'POST', body: ndjson([a, b]) });
    expect(res.status).toBe(204);
    await until(() => (stream.events.length >= 2 ? true : undefined));
    stream.cancel();
    expect(stream.events.map((e) => e.event)).toEqual(['perf.sample', 'ui.click']);
    // ts_server is the collector's clock.
    expect(typeof stream.events[0]!.ts_server).toBe('number');

    const metrics = await (await fetch(`${c.url}/metrics`)).text();
    expect(metrics).toContain('chat_client_fps{device="desktop-alice"} 59');
    expect(metrics).toContain('chat_client_cpu_percent{device="desktop-alice",proc="renderer"} 12');
    expect(metrics).toContain('chat_client_heap_mb{device="desktop-alice"} 80');
    expect(metrics).toContain('chat_client_react_queue{device="desktop-alice",state="inflight"} 2');
    expect(metrics).toContain('chat_client_send_queue{device="desktop-alice",state="pending"} 0');
    // 20 ms falls in le=33 and above, not in le=16.
    expect(metrics).toContain('chat_client_tap_to_paint_ms_bucket{le="16"} 0');
    expect(metrics).toContain('chat_client_tap_to_paint_ms_bucket{le="33"} 1');
    expect(metrics).toContain('chat_client_tap_to_paint_ms_bucket{le="+Inf"} 1');

    await stop?.(); stop = undefined;
    const lines = (await readFile(path.join(dir, 'runs', 'r1.ndjson'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!).event).toBe('ui.click');
  });

  it('an event with no run_id goes to adhoc.ndjson, and a run id cannot escape the folder', async () => {
    const c = await start();
    await fetch(`${c.url}/events`, { method: 'POST', body: ndjson([ev('ui.click', { target: 'x' }), ev('ui.click', { run_id: '../../evil', target: 'y' })]) });
    await stop?.(); stop = undefined;
    expect((await readdir(path.join(dir, 'runs'))).sort()).toEqual(['adhoc.ndjson']);
    expect((await readFile(path.join(dir, 'runs', 'adhoc.ndjson'), 'utf8')).trim().split('\n')).toHaveLength(2);
  });

  it('bad lines are skipped and the good ones still land', async () => {
    const c = await start();
    const res = await fetch(`${c.url}/events`, { method: 'POST', body: `not json\n${JSON.stringify(ev('ui.click', { run_id: 'r2' }))}\n{"no":"event"}\n` });
    expect(res.status).toBe(204);
    await stop?.(); stop = undefined;
    expect((await readFile(path.join(dir, 'runs', 'r2.ndjson'), 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  it('a page that connects late gets the recent events first', async () => {
    const c = await start();
    await fetch(`${c.url}/events`, { method: 'POST', body: ndjson([ev('react.tap', { op_id: 'a' })]) });
    const stream = await sse(`${c.url}/stream`, 1);
    await until(() => (stream.events.length >= 1 ? true : undefined));
    stream.cancel();
    expect(stream.events[0]!.op_id).toBe('a');
  });

  it('the web client on another local port may POST (CORS); a foreign origin gets no allow header', async () => {
    const c = await start();
    const pre = await fetch(`${c.url}/events`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:4173', 'Access-Control-Request-Method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('http://localhost:4173');
    const post = await fetch(`${c.url}/events`, { method: 'POST', headers: { Origin: 'http://127.0.0.1:4173' }, body: ndjson([ev('ui.click')]) });
    expect(post.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4173');
    const foreign = await fetch(`${c.url}/events`, { method: 'POST', headers: { Origin: 'https://example.com' }, body: ndjson([ev('ui.click')]) });
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('serves the live page at / and binds the loopback address', async () => {
    const c = await start();
    expect(c.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const page = await fetch(`${c.url}/`);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('EventSource');
    expect((await fetch(`${c.url}/nope`)).status).toBe(404);
  });

  it('a web device sends no cpu: /metrics has no cpu line for it, and a partial desktop sample keeps the other gauges', async () => {
    const c = await start();
    await fetch(`${c.url}/events`, { method: 'POST', body: ndjson([
      ev('perf.sample', { device_id: 'web-bob', fps: 60 }),
      ev('perf.sample', { device_id: 'desktop-alice', fps: 58 }),
      ev('perf.sample', { device_id: 'desktop-alice', cpu: { main: 5 }, gpu_util: 11, footprint_mb: 620, footprint: { renderer: 300, gpu: 200 } }),
    ]) });
    const metrics = await (await fetch(`${c.url}/metrics`)).text();
    expect(metrics).not.toContain('device="web-bob",proc');
    expect(metrics).toContain('chat_client_fps{device="web-bob"} 60');
    expect(metrics).toContain('chat_client_fps{device="desktop-alice"} 58');
    expect(metrics).toContain('chat_client_cpu_percent{device="desktop-alice",proc="main"} 5');
    expect(metrics).toContain('chat_client_gpu_percent{device="desktop-alice"} 11');
    expect(metrics).toContain('chat_client_footprint_mb{device="desktop-alice"} 620');
    expect(metrics).toContain('chat_client_footprint_proc_mb{device="desktop-alice",proc="gpu"} 200');
    expect(metrics).not.toContain('chat_client_footprint_mb{device="web-bob"}');
  });

  it('a device that stopped sampling leaves /metrics after staleMs; one still sampling stays', () => {
    let now = 1_000_000;
    const m = createMetrics({ now: () => now, staleMs: 30_000 });
    m.add(ev('perf.sample', { device_id: 'electron-closed', mem_mb: 725, fps: 60 }));
    m.add(ev('perf.sample', { device_id: 'web-live', fps: 60 }));
    now += 20_000;
    m.add(ev('perf.sample', { device_id: 'web-live', fps: 59 }));
    expect(m.text()).toContain('chat_client_mem_mb{device="electron-closed"} 725'); // 20 s: still within the window
    now += 15_000; // the closed device was last heard 35 s ago, the live one 15 s ago
    const text = m.text();
    expect(text).not.toContain('electron-closed');
    expect(text).not.toContain('chat_client_mem_mb');
    expect(text).toContain('chat_client_fps{device="web-live"} 59');
  });

  describe('OKR board', () => {
    const check = (row: string, name: string, status: string) => ({ row, name, status, measured: `${name} measured`, threshold: 'needs x', tier: 'playwright' });
    const startOkr = async () => {
      const c = await startCollector({ port: 0, dir, okrDir: dir });
      stop = () => c.close();
      return c;
    };
    const writeRun = async (run: string) => {
      const checks = path.join(dir, 'okr-runs', run, 'checks');
      await mkdir(checks, { recursive: true });
      await writeFile(path.join(checks, 'animation--fps-noise.json'), JSON.stringify(check('animation', 'fps-noise', 'pass')));
      await writeFile(path.join(checks, 'spam--req-per-sec.json'), JSON.stringify(check('spam', 'req-per-sec', 'fail')));
      await writeFile(path.join(dir, 'okr-runs', run, 'status.ndjson'), [
        { kr: 'kr1-animation', state: 'running', at: 1 }, { kr: 'kr1-animation', state: 'done', rc: 0, at: 2 }, { kr: 'kr2-spam', state: 'running', at: 3 },
      ].map((l) => JSON.stringify(l)).join('\n'));
    };

    it('/okr/state reads the latest run (the kr1 link): its checks, each KR state and the expected checks', async () => {
      await writeRun('2026-12-04T10-00-00-ab12');
      await symlink('okr-runs/2026-12-04T10-00-00-ab12/checks', path.join(dir, 'kr1'));
      const c = await startOkr();
      const state = await (await fetch(`${c.url}/okr/state`)).json() as {
        run: string; krs: Record<string, { state: string; rc?: number }>; checks: { row: string; name: string; status: string }[]; expected: Record<string, string[]>;
      };
      expect(state.run).toBe('2026-12-04T10-00-00-ab12');
      expect(state.krs['kr1-animation']).toMatchObject({ state: 'done', rc: 0 });
      expect(state.krs['kr2-spam']).toMatchObject({ state: 'running' });
      expect(state.checks.map((x) => `${x.row}/${x.name}=${x.status}`).sort()).toEqual(['animation/fps-noise=pass', 'spam/req-per-sec=fail']);
      expect(state.expected.animation).toContain('fps-noise');
      expect(Object.keys(state.expected)).toEqual(['animation', 'spam', 'sync', 'o2o', 'dal']);
    });

    it('/okr/state?run= picks a run; a bad id is refused, and no run yet is an empty state, not an error', async () => {
      await writeRun('r-older');
      const c = await startOkr();
      expect((await (await fetch(`${c.url}/okr/state?run=r-older`)).json() as { checks: unknown[] }).checks).toHaveLength(2);
      expect((await fetch(`${c.url}/okr/state?run=..%2F..%2Fetc`)).status).toBe(400);
      const none = await (await fetch(`${c.url}/okr/state`)).json() as { run: string | null; checks: unknown[]; krs: object };
      expect(none).toMatchObject({ run: null, checks: [], krs: {} });
    });

    it('serves the board at /okr, which polls /okr/state and listens to /stream', async () => {
      const c = await startOkr();
      const page = await fetch(`${c.url}/okr`);
      expect(page.headers.get('content-type')).toContain('text/html');
      const html = await page.text();
      expect(html).toContain('/okr/state');
      expect(html).toContain('EventSource');
    });
  });
});

describe('observe collector: what it refuses is counted and said', () => {
  let dir: string;
  let stop: (() => Promise<void>) | undefined;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'observe-')); });
  afterEach(async () => { await stop?.(); stop = undefined; await rm(dir, { recursive: true, force: true }); });
  const refusedLine = (metrics: string, reason: string) => metrics.split('\n').find((l) => l.startsWith(`chat_collector_refused_total{reason="${reason}"}`));

  it('a body over the limit is a 413, counted as too_large on /metrics, with one log line', async () => {
    const lines: string[] = [];
    const c = await startCollector({ port: 0, dir, maxBody: 1024, log: (l: string) => lines.push(l) });
    stop = () => c.close();
    const res = await fetch(`${c.url}/events`, { method: 'POST', body: ndjson(Array.from({ length: 20 }, (_, i) => ev('ui.click', { i, pad: 'x'.repeat(100) }))) });
    expect(res.status).toBe(413);
    const metrics = await (await fetch(`${c.url}/metrics`)).text();
    expect(metrics).toContain('# TYPE chat_collector_refused_total counter');
    expect(refusedLine(metrics, 'too_large')).toBe('chat_collector_refused_total{reason="too_large"} 1');
    expect(refusedLine(metrics, 'bad_json')).toBe('chat_collector_refused_total{reason="bad_json"} 0');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('refused too_large');
    // Nothing of the refused body was taken.
    expect(await readdir(path.join(dir, 'runs'))).toEqual([]);
  });

  it('a line that is not JSON is counted as bad_json, one that is not an event as bad_event; the good line still lands (204)', async () => {
    const lines: string[] = [];
    const c = await startCollector({ port: 0, dir, log: (l: string) => lines.push(l) });
    stop = () => c.close();
    const res = await fetch(`${c.url}/events`, { method: 'POST', body: `not json\n{broken\n${JSON.stringify(ev('ui.click'))}\n{"no":"event"}\n` });
    expect(res.status).toBe(204);
    const metrics = await (await fetch(`${c.url}/metrics`)).text();
    expect(refusedLine(metrics, 'bad_json')).toBe('chat_collector_refused_total{reason="bad_json"} 2');
    expect(refusedLine(metrics, 'bad_event')).toBe('chat_collector_refused_total{reason="bad_event"} 1');
    expect(refusedLine(metrics, 'too_large')).toBe('chat_collector_refused_total{reason="too_large"} 0');
    // One line per reason per request, not one per bad line.
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).toMatch(/refused bad_json x2/);
    expect(lines.join('\n')).toMatch(/refused bad_event x1/);
  });

  it('createMetrics lists every known reason at 0, counts more, and folds an unknown reason into error', () => {
    const m = createMetrics();
    for (const r of ['too_large', 'bad_json', 'bad_event', 'error']) expect(m.text()).toContain(`chat_collector_refused_total{reason="${r}"} 0`);
    m.refuse('too_large');
    m.refuse('bad_json', 3);
    m.refuse('something_new');
    const text = m.text();
    expect(text).toContain('chat_collector_refused_total{reason="too_large"} 1');
    expect(text).toContain('chat_collector_refused_total{reason="bad_json"} 3');
    expect(text).toContain('chat_collector_refused_total{reason="error"} 1');
    expect(text).not.toContain('something_new');
  });
});


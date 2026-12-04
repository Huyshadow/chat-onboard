import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { devicePulls, readRunEvents } from '../../helpers/reaction/pull-trace';

// What each device pulled during a live run, read back from the run's collector file (react.pull_end events of the page and the chat
// process): the series `device-pulls` beside `pull-trace` (that one is the server's truth; this is what each device actually asked and got).

const end = (device: string, over: Record<string, unknown> = {}) => ({
  event: 'react.pull_end', event_id: `e-${Math.random()}`, device_id: device, ts_client: { wall: 1_000, mono: 5 },
  conv_id: 3, reason: 'signal', msgs_asked: 2, msgs_answered: 2, bytes: 640, status: 'ok', ms: 41, ...over,
});

describe('devicePulls', () => {
  it('one row per react.pull_end: device, msgs answered, bytes, status, ts (the device\'s wall clock)', () => {
    expect(devicePulls([end('web-alice')])).toEqual([
      { device: 'web-alice', conv: 3, reason: 'signal', asked: 2, msgs: 2, bytes: 640, status: 'ok', ms: 41, ts: 1_000 },
    ]);
  });

  it('keeps the status of a failed or expired pull and leaves every other event out', () => {
    const rows = devicePulls([end('a', { status: 'resync_required', msgs_answered: 0 }), end('b', { status: 'error', msgs_answered: 0, bytes: 0 }), { event: 'react.pull_start', device_id: 'a' }, { event: 'perf.sample' }]);
    expect(rows.map((r) => [r.device, r.status, r.msgs])).toEqual([['a', 'resync_required', 0], ['b', 'error', 0]]);
  });

  it('a pull_end of the scheduled sync has no conv', () => {
    const { conv_id: _c, ...scheduled } = end('a', { reason: 'scheduled_delta' });
    expect(devicePulls([scheduled])[0]).not.toHaveProperty('conv');
  });

  it('only what was not taken before: events already seen are skipped, and so are those older than `since`', () => {
    const a = end('a', { event_id: 'one' });
    const old = end('a', { event_id: 'old', ts_client: { wall: 10, mono: 1 } });
    const seen = new Set<string>();
    expect(devicePulls([a, old], { seen, since: 500 })).toHaveLength(1);
    expect(devicePulls([a], { seen, since: 500 })).toEqual([]);
  });

  it('a device the event does not name is "?"', () => {
    const { device_id: _d, ...anon } = end('x');
    expect(devicePulls([anon])[0]!.device).toBe('?');
  });
});

describe('readRunEvents', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('reads the run\'s collector file, skips lines that are not JSON, and an absent file is no events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'obs-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'runs'));
    writeFileSync(join(dir, 'runs', 'r1.ndjson'), `${JSON.stringify(end('a'))}\nnot json\n${JSON.stringify({ event: 'perf.sample' })}\n`);
    expect(readRunEvents('r1', dir).map((e) => e.event)).toEqual(['react.pull_end', 'perf.sample']);
    expect(readRunEvents('missing', dir)).toEqual([]);
  });
});

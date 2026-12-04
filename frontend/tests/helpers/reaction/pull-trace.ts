// Standalone: no relative imports, erasable TypeScript only (Playwright loads the live helpers as CommonJS).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// What each device pulled during a live run, from the `react.pull_end` events the collector wrote to .run/observe/runs/<run_id>.ndjson
// (the page's and the chat process's pulls alike). The live helpers save it as the series `device-pulls` (see saveLiveSeries in
// tests/e2e/reaction/live.ts), next to `pull-trace`: that one is the server's truth for the messages a spec pulled as a user; this one is
// what each device actually asked and was answered, with how many bytes, how it ended and when.

export interface DevicePull {
  device: string;
  /** Absent for a scheduled-sync call (it asks about several chats). */
  conv?: number;
  reason?: string;
  asked: number;
  /** Messages in the answer. */
  msgs: number;
  bytes: number;
  /** ok, error, resync_required, forbidden. */
  status: string;
  ms: number;
  /** The device's wall clock, ms. */
  ts: number;
}

type Ev = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The run's client events, in file order; an absent file is no events, a line that is not JSON is skipped. */
export function readRunEvents(runId: string, observeDir = '.run/observe'): Ev[] {
  const file = join(observeDir, 'runs', `${runId}.ndjson`);
  if (!existsSync(file)) return [];
  const out: Ev[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const v = JSON.parse(line) as Ev;
      if (v && typeof v.event === 'string') out.push(v);
    } catch {
      // a torn last line
    }
  }
  return out;
}

/** One row per `react.pull_end`. `seen` (event ids) and `since` (wall ms) keep a spec that saves twice, or a run that holds earlier KRs' events, from repeating rows. */
export function devicePulls(events: readonly Ev[], opts: { seen?: Set<string>; since?: number } = {}): DevicePull[] {
  const out: DevicePull[] = [];
  for (const e of events) {
    if (e.event !== 'react.pull_end') continue;
    const id = typeof e.event_id === 'string' ? e.event_id : undefined;
    const ts = num((e.ts_client as { wall?: unknown } | undefined)?.wall);
    if (opts.since !== undefined && ts < opts.since) continue;
    if (id !== undefined && opts.seen) {
      if (opts.seen.has(id)) continue;
      opts.seen.add(id);
    }
    out.push({
      device: String(e.device_id ?? e.session_id ?? '?'),
      ...(typeof e.conv_id === 'number' && { conv: e.conv_id }),
      ...(typeof e.reason === 'string' && { reason: e.reason }),
      asked: num(e.msgs_asked), msgs: num(e.msgs_answered), bytes: num(e.bytes), status: String(e.status ?? '?'), ms: num(e.ms), ts,
    });
  }
  return out;
}

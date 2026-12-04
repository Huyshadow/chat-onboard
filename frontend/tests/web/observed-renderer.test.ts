import { describe, expect, it } from 'vitest';
import { ObservedRenderer, withObservation } from '../../src/renderer/features/chat/adapters/reaction-anim/observed-renderer';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';

// The harness's view of drawing: anim.start / anim.end around each reaction animation, and worker.render per worker render. A decorator,
// so the renderer itself (and the page when observing is off) stays as it was.

type Row = { event: string; [k: string]: unknown };
const request = (over: Partial<PlayRequest> = {}): PlayRequest => ({ host: {} as HTMLElement, reactKey: 'like', file: 'center.json', src: '/r.json', width: 24, height: 24, loop: false, size: 'small', ...over });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function rig() {
  const rows: Row[] = [];
  const pending: ((r: PlayResult) => void)[] = [];
  let refuse = false;
  const inner: ReactionRenderer = {
    kind: 'thorvg-worker',
    play: (): PlayHandle | null => {
      if (refuse) return null;
      const done = new Promise<PlayResult>((resolve) => pending.push(resolve));
      return { stop: () => undefined, done };
    },
    stats: () => ({ small: 1, big: 0, refused: 0, failed: 0 }),
    dispose: () => undefined,
  };
  const r = new ObservedRenderer(inner, { emit: (event, fields) => rows.push({ event, ...fields }) });
  return { r, rows, finish: (res: PlayResult) => pending.shift()!(res), refuse: () => { refuse = true; } };
}

describe('ObservedRenderer', () => {
  it('anim.start when a play begins, anim.end with the frames it lost and its longest frame when it ends', async () => {
    const t = rig();
    const handle = t.r.play(request());
    expect(handle).not.toBeNull();
    expect(t.rows).toEqual([{ event: 'anim.start', renderer: 'thorvg-worker', requested: 1, started: 1, skipped: 0 }]);
    t.finish({ outcome: 'ended', frames: 54, ms: 1000, drawMs: 80, maxFrameMs: 48.2 });
    await flush();
    // 1000 ms at 60 fps is 60 frames: 6 were not drawn
    expect(t.rows[1]).toEqual({ event: 'anim.end', renderer: 'thorvg-worker', requested: 1, started: 1, skipped: 0, dropped_frames: 6, max_frame_ms: 48.2 });
  });

  it('worker.render {ms, renderer} once per play, from the worker\'s own draw time', async () => {
    const t = rig();
    t.r.play(request());
    t.finish({ outcome: 'ended', frames: 60, ms: 1000, drawMs: 80.5 });
    await flush();
    expect(t.rows.filter((r) => r.event === 'worker.render')).toEqual([{ event: 'worker.render', ms: 80.5, renderer: 'thorvg-worker' }]);
  });

  it('a renderer that does not measure (no drawMs / maxFrameMs) gives no worker.render and no max_frame_ms', async () => {
    const t = rig();
    t.r.play(request());
    t.finish({ outcome: 'ended', frames: 60, ms: 1000 });
    await flush();
    expect(t.rows.filter((r) => r.event === 'worker.render')).toEqual([]);
    expect('max_frame_ms' in t.rows.find((r) => r.event === 'anim.end')!).toBe(false);
  });

  it('a play the renderer refused (reduced motion, cap) is requested and skipped, with no start or end', () => {
    const t = rig();
    t.refuse();
    expect(t.r.play(request())).toBeNull();
    expect(t.rows).toEqual([]);
    // the next start says so in its counters
  });

  it('the counters are cumulative: requested, started and skipped across plays', async () => {
    const t = rig();
    t.r.play(request());
    t.refuse();
    t.r.play(request());
    expect(t.rows).toEqual([{ event: 'anim.start', renderer: 'thorvg-worker', requested: 1, started: 1, skipped: 0 }]);
    t.finish({ outcome: 'ended', frames: 60, ms: 1000 });
    await flush();
    expect(t.rows.find((r) => r.event === 'anim.end')).toMatchObject({ requested: 2, started: 1, skipped: 1, dropped_frames: 0 });
  });

  it('a failed play counts as skipped; a stopped one with no frames loses none', async () => {
    const t = rig();
    t.r.play(request());
    t.finish({ outcome: 'failed', frames: 0, ms: 0 });
    await flush();
    expect(t.rows.find((r) => r.event === 'anim.end')).toMatchObject({ skipped: 1, dropped_frames: 0 });
  });

  it('is the renderer it wraps: kind, stats, stop and done pass through', async () => {
    const t = rig();
    expect(t.r.kind).toBe('thorvg-worker');
    expect(t.r.stats().small).toBe(1);
    const handle = t.r.play(request())!;
    t.finish({ outcome: 'ended', frames: 1, ms: 16 });
    await expect(handle.done).resolves.toMatchObject({ outcome: 'ended' });
  });
});

describe('withObservation', () => {
  it('wraps when an observer is given, and is the renderer itself when observing is off', () => {
    const inner = rig().r;
    expect(withObservation(inner, undefined)).toBe(inner);
    expect(withObservation(inner, { emit: () => undefined })).toBeInstanceOf(ObservedRenderer);
  });
});

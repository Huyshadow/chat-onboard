import { describe, expect, it, vi } from 'vitest';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { withPowerLimit } from '../../src/renderer/lib/reaction-anim/decorators/power-limit-renderer';

function setup() {
  const plays: { r: PlayRequest; handle: PlayHandle; end: () => void }[] = [];
  const inner: ReactionRenderer = {
    kind: 'thorvg-worker',
    play: (r) => {
      let end!: () => void;
      const done = new Promise<PlayResult>((res) => { end = () => res({ outcome: 'ended', frames: 1, ms: 1 }); });
      const handle: PlayHandle = { stop: vi.fn(), done };
      plays.push({ r, handle, end });
      return handle;
    },
    stats: () => ({ small: 0, big: 0, refused: 0, failed: 0 }),
    dispose: () => undefined,
  };
  const limited = withPowerLimit(inner);
  const host = () => document.createElement('span');
  const play = (h: HTMLElement, file: PlayRequest['file'], size: PlayRequest['size'] = 'small') =>
    limited.play({ host: h, reactKey: 'like', file, src: file, width: 24, height: 24, loop: false, size });
  return { limited, plays, host, play };
}

describe('withPowerLimit', () => {
  it('hover plays while hover is on (the start)', () => {
    const p = setup();
    expect(p.play(p.host(), 'hover.json')).not.toBeNull();
  });

  it('hover off stops the running hover plays only', () => {
    const p = setup();
    const hover = p.play(p.host(), 'hover.json')!;
    const tap = p.play(p.host(), 'center.json')!;
    p.limited.setRules({ hover: false, solo: false });
    expect(hover.stop).toHaveBeenCalledTimes(1);
    expect(tap.stop).not.toHaveBeenCalled();
  });

  it('every hover play while off is refused, and none reaches the renderer', () => {
    const p = setup();
    p.limited.setRules({ hover: false, solo: false });
    const h = p.host();
    expect([p.play(h, 'hover.json'), p.play(h, 'hover.json'), p.play(h, 'hover.json')]).toEqual([null, null, null]);
    expect(p.plays).toHaveLength(0);
  });

  it('tap and long press clips pass while hover is off', () => {
    const p = setup();
    p.limited.setRules({ hover: false, solo: false });
    const h = p.host();
    for (const file of ['center.json', 'around.json', 'activate.json', 'effect.json'] as const) expect(p.play(h, file)).not.toBeNull();
    expect(p.plays).toHaveLength(4);
  });

  it('hover on again plays the next hover only', () => {
    const p = setup();
    p.limited.setRules({ hover: false, solo: false });
    p.play(p.host(), 'hover.json');
    p.limited.setRules({ hover: true, solo: false });
    expect(p.plays).toHaveLength(0);
    expect(p.play(p.host(), 'hover.json')).not.toBeNull();
    expect(p.plays).toHaveLength(1);
  });

  it('solo: a tap on a new host stops the one before; a tap\'s around + center share a host and run together', () => {
    const p = setup();
    p.limited.setRules({ hover: false, solo: true });
    const a = p.host();
    const around = p.play(a, 'around.json')!;
    const center = p.play(a, 'center.json')!;
    expect(around.stop).not.toHaveBeenCalled();
    const b = p.host();
    const next = p.play(b, 'center.json')!;
    expect(around.stop).toHaveBeenCalledTimes(1);
    expect(center.stop).toHaveBeenCalledTimes(1);
    expect(next.stop).not.toHaveBeenCalled();
  });

  it('solo: a long press stops a running tap', () => {
    const p = setup();
    p.limited.setRules({ hover: false, solo: true });
    const tap = p.play(p.host(), 'center.json')!;
    p.play(p.host(), 'effect.json', 'big');
    expect(tap.stop).toHaveBeenCalledTimes(1);
  });

  it('solo on keeps only the newest host\'s plays; an ended play is forgotten', async () => {
    const p = setup();
    const first = p.play(p.host(), 'center.json')!;
    const ended = p.play(p.host(), 'center.json')!;
    const newest = p.play(p.host(), 'center.json')!;
    p.plays[1]!.end();
    await ended.done;
    p.limited.setRules({ hover: false, solo: true });
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(ended.stop).not.toHaveBeenCalled();
    expect(newest.stop).not.toHaveBeenCalled();
  });

  it('solo off: plays on different hosts run together', () => {
    const p = setup();
    const a = p.play(p.host(), 'center.json')!;
    p.play(p.host(), 'center.json');
    expect(a.stop).not.toHaveBeenCalled();
  });
});

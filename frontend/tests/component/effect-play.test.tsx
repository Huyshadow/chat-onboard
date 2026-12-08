import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewReacts } from '../../src/shared/domain/chat-view';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';
import { ReactionRendererContext } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { ReactChip, type ReactFlash } from '../../src/renderer/features/chat/presentation/components/FramePicker';
import { ReactionRendererFactory } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

// `react.effect_play`'s hook: ReactionLottie's `onEffect`, passed up by ReactChip as `onEffectPlay` with the source of the play. The probe
// (`pageEffectPlay`) that turns it into an event is tested in tests/unit/observe/probe-effect.test.ts.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/features/chat/presentation/reactions/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

class FakeRenderer implements ReactionRenderer {
  readonly kind = 'css';
  readonly plays: PlayRequest[] = [];
  refuse = false;
  play(req: PlayRequest): PlayHandle | null {
    if (this.refuse) return null;
    this.plays.push(req);
    return { stop: () => undefined, done: new Promise<PlayResult>(() => undefined) };
  }
  stats() { return { small: 0, big: 0, refused: 0, failed: 0 }; }
  dispose() {}
}

class SeenEverything {
  observe(el: Element) { this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
  constructor(private readonly cb: IntersectionObserverCallback) {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

beforeEach(() => {
  // The effect report, not when a seen pill starts: no dwell or scroll gate here (receiver-play.test.tsx has those).
  ReactionRendererFactory.configure({ ...DEFAULT_REACTION_CONFIG, scrollRules: false });
  vi.stubGlobal('IntersectionObserver', SeenEverything);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  ReactionRendererFactory.configure(DEFAULT_REACTION_CONFIG);
  assets.urls.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const lottie = () => { for (const f of ['center.json', 'around.json', 'effect.json', 'activate.json']) assets.urls.set(`heart/${f}`, `/a/heart/${f}`); };
const reacts = (unplayed?: ChatViewReacts['unplayed']): ChatViewReacts => ({ rows: [{ userId: 'bob', reactKey: 'heart', count: 2 }], pending: false, failed: false, ...(unplayed && { unplayed }) });

function mount(r: ChatViewReacts, props: { flash?: ReactFlash | null; renderer?: FakeRenderer } = {}) {
  const renderer = props.renderer ?? new FakeRenderer();
  const onEffectPlay = vi.fn();
  const chip = (flash: ReactFlash | null | undefined) => (
    <ReactionRendererContext.Provider value={renderer}>
      <ReactChip reacts={r} viewer="bob" sender="bob" flash={flash ?? null} onUnplayedSeen={() => undefined} onEffectPlay={onEffectPlay} />
    </ReactionRendererContext.Provider>
  );
  const view = render(chip(props.flash));
  return { renderer, onEffectPlay, flash: (f: ReactFlash | null) => view.rerender(chip(f)) };
}

describe('onEffectPlay: the big effect layer started on a surface', () => {
  it("another member's long press, seen once: one report with source signal", () => {
    lottie();
    const { renderer, onEffectPlay } = mount(reacts({ reactKey: 'heart', rev: 7, effect: 'big' }));
    expect(renderer.plays.map((p) => p.file)).toEqual(['effect.json', 'activate.json']);
    expect(onEffectPlay).toHaveBeenCalledTimes(1);
    expect(onEffectPlay).toHaveBeenCalledWith({ reactKey: 'heart', source: 'signal' });
  });

  it('my own long press: one report with source local, once per play', () => {
    lottie();
    const { renderer, onEffectPlay, flash } = mount(reacts(), { flash: null });
    flash({ reactKey: 'heart', size: 'big', nonce: 1 });
    expect(onEffectPlay).toHaveBeenCalledTimes(1);
    expect(onEffectPlay).toHaveBeenLastCalledWith({ reactKey: 'heart', source: 'local' });
    flash({ reactKey: 'heart', size: 'big', nonce: 2 }); // a second long press is a second play
    expect(onEffectPlay).toHaveBeenCalledTimes(2);
    expect(renderer.plays.filter((p) => p.file === 'effect.json')).toHaveLength(2);
  });

  it('a tap (small) and a play without an effect layer report nothing', () => {
    lottie();
    const tap = mount(reacts(), { flash: { reactKey: 'heart', size: 'small', nonce: 1 } });
    expect(tap.renderer.plays.length).toBeGreaterThan(0);
    expect(tap.onEffectPlay).not.toHaveBeenCalled();
    cleanup();
    assets.urls.clear(); // the SVG set: no Lottie files at all, so no effect plays
    const svg = mount(reacts(), { flash: { reactKey: 'heart', size: 'big', nonce: 1 } });
    expect(svg.renderer.plays).toHaveLength(0);
    expect(svg.onEffectPlay).not.toHaveBeenCalled();
    cleanup();
    assets.urls.set('heart/center.json', '/a/heart/center.json'); // a big play that falls back to `center`: not the effect
    const center = mount(reacts(), { flash: { reactKey: 'heart', size: 'big', nonce: 1 } });
    expect(center.renderer.plays.map((p) => p.file)).toEqual(['center.json']);
    expect(center.onEffectPlay).not.toHaveBeenCalled();
  });

  it('a renderer that refuses the play reports nothing', () => {
    lottie();
    const renderer = new FakeRenderer();
    renderer.refuse = true;
    const { onEffectPlay } = mount(reacts({ reactKey: 'heart', rev: 7, effect: 'big' }), { renderer });
    act(() => undefined);
    expect(onEffectPlay).not.toHaveBeenCalled();
  });
});

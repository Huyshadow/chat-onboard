import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewReacts } from '../../src/shared/domain/chat-view';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { ReactionRendererContext } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { ReactChip } from '../../src/renderer/features/chat/presentation/reactions/components/ReactChip';
import { BrowserThread } from '../../src/renderer/web/thread/BrowserThread';
import { createPageReacts } from '../../src/renderer/features/chat/application/reactions/page-reacts';
import { ReceiveBudgetContext } from '../../src/renderer/features/chat/presentation/reactions/receive-budget';
import { createReceiveBudget } from '../../src/renderer/lib/reaction-anim/core/receive-budget';
import { ScrollGateContext, StartPacerContext, createScrollGate, createStartPacer, type ScrollGate, type StartPacer } from '../../src/renderer/features/chat/presentation/reactions/receive-rules';
import { renderWithReactions, setReactionConfig } from '../helpers/reaction/reaction-factory';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';
import { RECEIVE_PLAY_MAX_MS, RECEIVE_PLAY_TTL_MS } from '../../src/shared/limits';
import type { ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/lib/reaction-anim/assets/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

interface FakePlay { req: PlayRequest; finish(outcome: PlayResult['outcome']): void }

/** Records every play; `refuse` makes it answer null, as a renderer does under reduced motion or a full cap. */
class FakeRenderer implements ReactionRenderer {
  readonly kind = 'css';
  readonly plays: FakePlay[] = [];
  refused = 0;
  refuse = false;
  /** RendererStats.busy: what the load-based rest reads when a play ends. */
  busy = 0;
  stopped = 0;
  play(req: PlayRequest): PlayHandle | null {
    if (this.refuse) {
      this.refused += 1;
      return null;
    }
    let resolve!: (r: PlayResult) => void;
    const done = new Promise<PlayResult>((r) => { resolve = r; });
    this.plays.push({ req, finish: (outcome) => resolve({ outcome, frames: 1, ms: 1 }) });
    return { stop: () => { this.stopped += 1; resolve({ outcome: 'stopped', frames: 0, ms: 0 }); }, done };
  }
  stats() { return { small: 0, big: 0, refused: this.refused, failed: 0, busy: this.busy }; }
  dispose() {}
}

/**
 * One IntersectionObserver per pill; the test says how much of the pill is on screen. Like the real one, a new
 * observer reports the target's current state as soon as it observes it.
 */
const io = vi.hoisted(() => ({ ratio: 0, observers: [] as { cb: IntersectionObserverCallback; threshold: unknown; targets: Element[]; live: boolean }[] }));
const entryOf = (target: Element, ratio: number) => ({ target, isIntersecting: ratio > 0, intersectionRatio: ratio }) as unknown as IntersectionObserverEntry;
class FakeIntersectionObserver {
  private readonly entry: (typeof io.observers)[number];
  constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.entry = { cb, threshold: options?.threshold, targets: [], live: true };
    io.observers.push(this.entry);
  }
  observe(el: Element) {
    this.entry.targets.push(el);
    this.entry.cb([entryOf(el, io.ratio)], this as unknown as IntersectionObserver);
  }
  unobserve() {}
  disconnect() { this.entry.live = false; }
  takeRecords() { return []; }
}
function showPill(ratio: number) {
  io.ratio = ratio;
  for (const o of io.observers.filter((x) => x.live)) {
    act(() => o.cb(o.targets.map((t) => entryOf(t, ratio)), {} as IntersectionObserver));
  }
}

/** The window: visible and focused unless the test says otherwise. */
const win = { visible: true, focused: true };
function setWindow(next: Partial<typeof win>) {
  Object.assign(win, next);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(win.focused ? 'focus' : 'blur'));
  });
}

// The cooldown between a pill's received plays, the scroll rules (9b/9c/19) and the load-based rest have their own tests below;
// the others check other rules and run without them (a pill plays as soon as half of it is seen).
const NO_COOLDOWN = { ...DEFAULT_REACTION_CONFIG, receiveCooldownMs: 0, scrollRules: false, adaptiveRest: false };
const BIG_WAIT_MS = DEFAULT_REACTION_CONFIG.receiveBigWaitMs;

beforeEach(() => {
  setReactionConfig(NO_COOLDOWN);
  io.observers = [];
  io.ratio = 0;
  Object.assign(win, { visible: true, focused: true });
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (win.visible ? 'visible' : 'hidden'));
  vi.spyOn(document, 'hasFocus').mockImplementation(() => win.focused);
  assets.urls.set('heart/center.json', '/assets/heart/center.json');
});

afterEach(() => {
  cleanup();
  setReactionConfig(DEFAULT_REACTION_CONFIG);
  assets.urls.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const reacts = (unplayed: ChatViewReacts['unplayed']): ChatViewReacts => ({
  rows: [{ userId: 'alice', reactKey: 'heart', count: 3 }, { userId: 'bob', reactKey: 'like', count: 1 }],
  pending: false, failed: false, unplayed,
});

function mount(r: ChatViewReacts, opts: { renderer?: FakeRenderer } = {}) {
  const renderer = opts.renderer ?? new FakeRenderer();
  const onUnplayedSeen = vi.fn();
  const chip = (x: ChatViewReacts) => (
    <ReactionRendererContext.Provider value={renderer}>
      <ReactChip reacts={x} viewer="bob" onUnplayedSeen={onUnplayedSeen} />
    </ReactionRendererContext.Provider>
  );
  const view = renderWithReactions(chip(r));
  return { ...view, renderer, onUnplayedSeen, update: (x: ChatViewReacts) => view.rerender(chip(x)) };
}

describe('receiver: an unplayed tap plays once when the pill is seen', () => {
  it('plays once when pill visible and window active', () => {
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    expect(io.observers.some((o) => Array.isArray(o.threshold) && o.threshold.includes(0.5))).toBe(true);
    expect(renderer.plays).toHaveLength(0);
    showPill(0.6);
    expect(renderer.plays).toHaveLength(1);
    expect(renderer.plays[0]!.req).toMatchObject({ reactKey: 'heart', file: 'center.json', size: 'small', loop: false });
    // Marked when the play starts, not when it ends: a crash mid-play never plays it again.
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
    // Scrolling away and back while the view still says unplayed (the mark is on its way) plays nothing more.
    showPill(0);
    showPill(1);
    expect(renderer.plays).toHaveLength(1);
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
  });

  it('not visible → no play', () => {
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(0.4);
    expect(renderer.plays).toHaveLength(0);
    expect(onUnplayedSeen).not.toHaveBeenCalled();
  });

  it('window inactive → no play', () => {
    win.focused = false;
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(1);
    expect(renderer.plays).toHaveLength(0);
    setWindow({ focused: true, visible: false });
    expect(renderer.plays).toHaveLength(0);
    expect(onUnplayedSeen).not.toHaveBeenCalled();
    // The person comes back to the window with the pill still on screen: now it plays.
    setWindow({ visible: true });
    expect(renderer.plays).toHaveLength(1);
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
  });

  it('second view after marking → no play', async () => {
    const { renderer, onUnplayedSeen, update } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(1);
    await act(async () => renderer.plays[0]!.finish('ended'));
    // The engine took the mark: the view no longer carries an unplayed tap.
    update(reacts(null));
    showPill(0);
    showPill(1);
    expect(renderer.plays).toHaveLength(1);
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
    // A newer tap by another member starts a new unread period: one more play.
    update(reacts({ reactKey: 'heart', rev: 8 }));
    expect(renderer.plays).toHaveLength(2);
    expect(onUnplayedSeen).toHaveBeenLastCalledWith(8);
  });

  it('marks played even when the play is refused', () => {
    const renderer = new FakeRenderer();
    renderer.refuse = true;
    const { onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }), { renderer });
    showPill(1);
    expect(renderer.refused).toBe(1);
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
  });

  it('marks played when this build has no animation file (static icon)', () => {
    assets.urls.clear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(1);
    expect(renderer.plays).toHaveLength(0);
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
  });

  it('without onUnplayedSeen the pill observes nothing', () => {
    renderWithReactions(<ReactChip reacts={reacts({ reactKey: 'heart', rev: 7 })} viewer="bob" />);
    expect(io.observers).toHaveLength(0);
  });
});

describe('receiver under a flood: one play per pill, a few per page', () => {
  it('a newer tap that lands mid-play waits for the end, then only the newest plays', async () => {
    const { renderer, onUnplayedSeen, update } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(1);
    expect(renderer.plays).toHaveLength(1);
    // Two more pulls while rev 7 plays: it is not cut off, and rev 8 is never played.
    update(reacts({ reactKey: 'heart', rev: 8 }));
    update(reacts({ reactKey: 'heart', rev: 9 }));
    expect(renderer.plays).toHaveLength(1);
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(renderer.plays).toHaveLength(2);
    expect(onUnplayedSeen.mock.calls.map((c) => c[0])).toEqual([7, 9]);
    // Nothing newer came during rev 9: its end plays nothing.
    await act(async () => renderer.plays[1]!.finish('ended'));
    expect(renderer.plays).toHaveLength(2);
  });

  /** Three pills (revs 11, 12, 13) on a page whose share is 2 small; `update(i, r)` gives pill i a newer tap. */
  function mountFlood(budget = createReceiveBudget({ small: 2, big: 1 })) {
    const renderer = new FakeRenderer();
    const seen = vi.fn();
    const taps = [11, 12, 13].map((rev) => reacts({ reactKey: 'heart', rev, at: Date.now() }));
    const page = () => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          {taps.map((r, i) => <ReactChip key={i} reacts={r} viewer="bob" onUnplayedSeen={seen} />)}
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(page());
    const update = (i: number, r: ChatViewReacts) => { taps[i] = r; view.rerender(page()); };
    return { ...view, renderer, budget, seen, update };
  }

  it('over the page budget a pill keeps its latest tap (not marked played) and plays it when a slot frees', async () => {
    const { renderer, budget, seen } = mountFlood();
    showPill(1);
    expect(renderer.plays).toHaveLength(2);
    expect(seen.mock.calls.map((c) => c[0])).toEqual([11, 12]);
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(renderer.plays).toHaveLength(3);
    expect(seen.mock.calls.map((c) => c[0])).toEqual([11, 12, 13]);
    expect(budget.stats()).toMatchObject({ played: 3, dropped: 0, late: 1, active: { small: 2 } });
  });

  it('the power ladder goes to minimal (share 0): the received plays running stop and their slots go back', async () => {
    const { renderer, budget } = mountFlood();
    showPill(1);
    expect(renderer.plays).toHaveLength(2);
    await act(async () => budget.setLimits({ small: 0, big: 0 }));
    expect(renderer.stopped).toBe(2);
    expect(budget.stats().active).toEqual({ small: 0, big: 0 });
    // The third pill left the line: nothing more plays.
    expect(renderer.plays).toHaveLength(2);
  });

  it('newer taps on a pill in line replace its latest: only the last one plays, once', async () => {
    const { renderer, seen, update } = mountFlood();
    showPill(1);
    update(2, reacts({ reactKey: 'heart', rev: 14, at: Date.now() }));
    update(2, reacts({ reactKey: 'heart', rev: 15, at: Date.now() }));
    expect(renderer.plays).toHaveLength(2);
    await act(async () => renderer.plays[1]!.finish('ended'));
    expect(renderer.plays).toHaveLength(3);
    expect(seen.mock.calls.map((c) => c[0])).toEqual([11, 12, 15]);
  });

  it('a burst of long presses: one big play, the ones waiting past REACTION_RECEIVE_BIG_WAIT_MS play as taps instead of queueing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const renderer = new FakeRenderer();
      const budget = createReceiveBudget({ small: 4, big: 1 });
      const seen = vi.fn();
      const taps = [21, 22, 23].map((rev) => reacts({ reactKey: 'heart', rev, effect: 'big', at: Date.now() }));
      renderWithReactions(
        <ReceiveBudgetContext.Provider value={budget}>
          <ReactionRendererContext.Provider value={renderer}>
            {taps.map((r, i) => <ReactChip key={i} reacts={r} viewer="bob" onUnplayedSeen={seen} />)}
          </ReactionRendererContext.Provider>
        </ReceiveBudgetContext.Provider>,
      );
      showPill(1);
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big']);
      act(() => { vi.advanceTimersByTime(BIG_WAIT_MS - 1); });
      expect(renderer.plays).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(1); });
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'small', 'small']);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([21, 22, 23]);
      expect(budget.stats().active).toEqual({ small: 2, big: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  /** Pills that each got one long press now; the page's share is `small` taps and one big. */
  function mountLongPresses(revs: number[], small: number) {
    const renderer = new FakeRenderer();
    const budget = createReceiveBudget({ small, big: 1 });
    const seen = vi.fn();
    const taps = revs.map((rev) => reacts({ reactKey: 'heart', rev, effect: 'big', at: Date.now() }));
    renderWithReactions(
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          {taps.map((r, i) => <ReactChip key={i} reacts={r} viewer="bob" onUnplayedSeen={seen} />)}
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>,
    );
    showPill(1);
    return { renderer, budget, seen };
  }

  it('REACTION_RECEIVE_BIG_WAIT_MS sets how long a long press waits for the big slot', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setReactionConfig({ ...NO_COOLDOWN, receiveBigWaitMs: 500 });
      const { renderer } = mountLongPresses([31, 32], 4);
      act(() => { vi.advanceTimersByTime(499); });
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big']);
      act(() => { vi.advanceTimersByTime(1); });
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'small']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a long press past the big wait while the small share is full too waits in the small line and plays as a tap when a slot frees', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const budget = createReceiveBudget({ small: 1, big: 1 });
      const holdSmall = budget.take('small')!;
      const renderer = new FakeRenderer();
      const seen = vi.fn();
      const taps = [41, 42].map((rev) => reacts({ reactKey: 'heart', rev, effect: 'big', at: Date.now() }));
      renderWithReactions(
        <ReceiveBudgetContext.Provider value={budget}>
          <ReactionRendererContext.Provider value={renderer}>
            {taps.map((r, i) => <ReactChip key={i} reacts={r} viewer="bob" onUnplayedSeen={seen} />)}
          </ReactionRendererContext.Provider>
        </ReceiveBudgetContext.Provider>,
      );
      showPill(1);
      act(() => { vi.advanceTimersByTime(BIG_WAIT_MS); });
      // Past the big wait it asks for a small slot; there is none: it waits (not marked played, not dropped).
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big']);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([41]);
      act(() => holdSmall());
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'small']);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([41, 42]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Spammer S (pill 0) long-presses every 300 ms; B (pill 1) long-presses once at `bAt` ms into S's 3 s big play. */
  async function spamRun(bAt: number) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const renderer = new FakeRenderer();
    const budget = createReceiveBudget({ small: 4, big: 1 });
    const seen = vi.fn();
    const t0 = Date.now();
    const taps: ChatViewReacts[] = [reacts({ reactKey: 'heart', rev: 100, effect: 'big', at: t0 }), reacts(null)];
    const page = () => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          {taps.map((r, i) => <ReactChip key={i} reacts={r} viewer="bob" onUnplayedSeen={seen} />)}
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(page());
    showPill(1);
    let rev = 100;
    for (let ms = 300; ms < 3000; ms += 300) {
      act(() => { vi.advanceTimersByTime(300); });
      taps[0] = reacts({ reactKey: 'heart', rev: ++rev, effect: 'big', at: Date.now() });
      if (ms >= bAt && taps[1]!.unplayed === null) taps[1] = reacts({ reactKey: 'heart', rev: 900, effect: 'big', at: Date.now() });
      view.rerender(page());
    }
    act(() => { vi.advanceTimersByTime(3000 - 2700); });
    await act(async () => renderer.plays[0]!.finish('ended'));
    return { renderer, seen, taps, rerender: () => view.rerender(page()) };
  }

  it('spam: a long press from someone else late in the spammer\'s big play gets the big slot next', async () => {
    try {
      const { renderer, seen } = await spamRun(1500);
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'big']);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([100, 900]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('spam: a long press from someone else early in the spammer\'s big play plays as a tap; the spammer\'s next play is small too, and the big slot goes to the other pill\'s next long press', async () => {
    try {
      const { renderer, seen, taps, rerender } = await spamRun(300);
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'small', 'small']);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([100, 900, 109]);
      // The other pill's tap play ends; its next long press finds the big slot free (the spammer's play is a tap).
      await act(async () => renderer.plays[1]!.finish('ended'));
      taps[1] = reacts({ reactKey: 'heart', rev: 901, effect: 'big', at: Date.now() });
      rerender();
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'small', 'small', 'big']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('spam: a pill alone getting long presses keeps playing big (nobody was downgraded)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { renderer, update } = mount(reacts({ reactKey: 'heart', rev: 50, effect: 'big', at: Date.now() }));
      showPill(1);
      act(() => { vi.advanceTimersByTime(1000); });
      update(reacts({ reactKey: 'heart', rev: 51, effect: 'big', at: Date.now() }));
      act(() => { vi.advanceTimersByTime(1000); });
      await act(async () => renderer.plays[0]!.finish('ended'));
      expect(renderer.plays.map((p) => p.req.size)).toEqual(['big', 'big']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a latest tap that went stale in line is marked played without a play, and the slot goes back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { renderer, budget, seen } = mountFlood();
      // The taps waited off screen most of their TTL; the plays started when seen stay well inside RECEIVE_PLAY_MAX_MS.
      act(() => { vi.advanceTimersByTime(RECEIVE_PLAY_TTL_MS - 1_000); });
      showPill(1);
      act(() => { vi.advanceTimersByTime(1_001); });
      await act(async () => renderer.plays[0]!.finish('ended'));
      expect(renderer.plays).toHaveLength(2);
      expect(seen.mock.calls.map((c) => c[0])).toEqual([11, 12, 13]);
      expect(budget.stats().active.small).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a small tap on an emoji the pill does not show (past its 3 icons) floats over the pill, and its end frees the slot', async () => {
    const budget = createReceiveBudget({ small: 2, big: 1 });
    const renderer = new FakeRenderer();
    const seen = vi.fn();
    assets.urls.set('like/center.json', '/assets/like/center.json');
    assets.urls.set('wow/center.json', '/assets/wow/center.json');
    const four = (unplayed: ChatViewReacts['unplayed']): ChatViewReacts => ({
      rows: [
        { userId: 'alice', reactKey: 'heart', count: 4 }, { userId: 'alice', reactKey: 'like', count: 3 },
        { userId: 'alice', reactKey: 'haha', count: 2 }, { userId: 'carol', reactKey: 'wow', count: 1 },
      ],
      pending: false, failed: false, unplayed,
    });
    const page = (r: ChatViewReacts) => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          <ReactChip reacts={r} viewer="bob" onUnplayedSeen={seen} />
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(page(four({ reactKey: 'wow', rev: 21 })));
    showPill(1);
    // 'wow' is 4th: it plays above the pill; the pill keeps its 3 icons.
    expect(renderer.plays.map((p) => p.req.reactKey)).toEqual(['wow']);
    expect(view.getByTestId('reaction-float')).toBeTruthy();
    expect(view.container.querySelectorAll('.chat-react-chip [data-react-key]')).toHaveLength(3);
    expect(seen.mock.calls.map((c) => c[0])).toEqual([21]);
    expect(budget.stats().active.small).toBe(1);
    // Its play ends: the float goes and the slot is free, so the pill is not stuck.
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(view.queryByTestId('reaction-float')).toBeNull();
    expect(budget.stats().active.small).toBe(0);
  });

  it('a pill in line that unmounts leaves the line', async () => {
    const budget = createReceiveBudget({ small: 1, big: 1 });
    const renderer = new FakeRenderer();
    const pill = (rev: number) => <ReactChip reacts={reacts({ reactKey: 'heart', rev, at: Date.now() })} viewer="bob" onUnplayedSeen={() => undefined} />;
    const page = (both: boolean) => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          <div key="a">{pill(1)}</div>
          {both && <div key="b">{pill(2)}</div>}
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(page(true));
    showPill(1);
    view.rerender(page(false));
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(renderer.plays).toHaveLength(1);
    expect(budget.stats()).toMatchObject({ late: 0, active: { small: 0 } });
  });

  it('REACTION_RECEIVE_LATEST=0: over the page budget a pill drops its play (marked played, the count still shows it)', async () => {
    setReactionConfig({ ...NO_COOLDOWN, receiveLatest: false });
    const { renderer, budget, seen } = mountFlood();
    showPill(1);
    expect(renderer.plays).toHaveLength(2);
    expect(seen).toHaveBeenCalledTimes(3);
    expect(budget.stats()).toMatchObject({ played: 2, dropped: 1, late: 0 });
    // A finished play frees its slot; the dropped tap never plays.
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(renderer.plays).toHaveLength(2);
    expect(budget.stats().active.small).toBe(1);
  });

  it('a tap older than 10 s when its pill is first seen never plays (marked played)', () => {
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7, at: Date.now() - RECEIVE_PLAY_TTL_MS - 1 }));
    showPill(1);
    expect(renderer.plays).toHaveLength(0);
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
  });

  it('a tap younger than 10 s plays', () => {
    const { renderer } = mount(reacts({ reactKey: 'heart', rev: 7, at: Date.now() - RECEIVE_PLAY_TTL_MS + 2_000 }));
    showPill(1);
    expect(renderer.plays).toHaveLength(1);
  });

  it('REACTION_RECEIVE_PLAY=restart: a newer tap stops the play and starts at once (the old behavior)', () => {
    setReactionConfig({ ...NO_COOLDOWN, receivePlay: 'restart' });
    try {
      const { renderer, onUnplayedSeen, update } = mount(reacts({ reactKey: 'heart', rev: 7 }));
      showPill(1);
      update(reacts({ reactKey: 'heart', rev: 8 }));
      expect(renderer.plays).toHaveLength(2);
      expect(onUnplayedSeen.mock.calls.map((c) => c[0])).toEqual([7, 8]);
    } finally {
      setReactionConfig(NO_COOLDOWN);
    }
  });

  it('after a play ends, the pill waits the cooldown, then plays only the newest tap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setReactionConfig({ ...NO_COOLDOWN, receiveCooldownMs: 2_000 });
      const { renderer, onUnplayedSeen, update } = mount(reacts({ reactKey: 'heart', rev: 7 }));
      showPill(1);
      await act(async () => renderer.plays[0]!.finish('ended'));
      update(reacts({ reactKey: 'heart', rev: 8, at: Date.now() }));
      update(reacts({ reactKey: 'heart', rev: 9, at: Date.now() }));
      // Inside the cooldown: the count shows the taps, nothing plays.
      act(() => { vi.advanceTimersByTime(1_900); });
      expect(renderer.plays).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(200); });
      expect(renderer.plays).toHaveLength(2);
      expect(onUnplayedSeen.mock.calls.map((c) => c[0])).toEqual([7, 9]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a tap after the cooldown has passed plays at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setReactionConfig({ ...NO_COOLDOWN, receiveCooldownMs: 2_000 });
      const { renderer, update } = mount(reacts({ reactKey: 'heart', rev: 7 }));
      showPill(1);
      await act(async () => renderer.plays[0]!.finish('ended'));
      act(() => { vi.advanceTimersByTime(5_000); });
      update(reacts({ reactKey: 'heart', rev: 8, at: Date.now() }));
      expect(renderer.plays).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unmounted pill gives its slot back', () => {
    const budget = createReceiveBudget({ small: 1, big: 1 });
    const view = renderWithReactions(
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={new FakeRenderer()}>
          <ReactChip reacts={reacts({ reactKey: 'heart', rev: 7 })} viewer="bob" onUnplayedSeen={() => undefined} />
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>,
    );
    showPill(1);
    expect(budget.stats().active.small).toBe(1);
    view.unmount();
    expect(budget.stats().active.small).toBe(0);
  });

  it('a received play that never ends (a hung worker) is stopped after RECEIVE_PLAY_MAX_MS and gives its slot back', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const budget = createReceiveBudget({ small: 1, big: 1 });
      const renderer = new FakeRenderer();
      const page = (r: ChatViewReacts) => (
        <ReceiveBudgetContext.Provider value={budget}>
          <ReactionRendererContext.Provider value={renderer}>
            <ReactChip reacts={r} viewer="bob" onUnplayedSeen={() => undefined} />
          </ReactionRendererContext.Provider>
        </ReceiveBudgetContext.Provider>
      );
      const view = renderWithReactions(page(reacts({ reactKey: 'heart', rev: 7, at: Date.now() })));
      showPill(1);
      expect(renderer.plays).toHaveLength(1);
      // The play's done never resolves, as when its worker stops answering without an error.
      act(() => { vi.advanceTimersByTime(RECEIVE_PLAY_MAX_MS - 1); });
      expect(renderer.stopped).toBe(0);
      expect(budget.stats().active.small).toBe(1);
      act(() => { vi.advanceTimersByTime(1); });
      expect(renderer.stopped).toBe(1);
      expect(budget.stats().active.small).toBe(0);
      // The pill is not stuck: its next tap plays.
      view.rerender(page(reacts({ reactKey: 'heart', rev: 8, at: Date.now() })));
      expect(renderer.plays).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('scroll rules: when a seen pill starts its received play (9b, 9c) and when it stops (19)', () => {
  const RULES = { ...DEFAULT_REACTION_CONFIG, receiveCooldownMs: 0 };
  let gate: ScrollGate;
  let pacer: StartPacer;
  const fast = () => gate.step(20, 16, Date.now()); // 1250 px/s
  const slow = () => gate.step(8, 16, Date.now()); // 500 px/s: reading
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  function mountRules(r: ChatViewReacts, renderer = new FakeRenderer(), budget = createReceiveBudget()) {
    const onUnplayedSeen = vi.fn();
    const chip = (x: ChatViewReacts) => (
      <ScrollGateContext.Provider value={gate}>
        <StartPacerContext.Provider value={pacer}>
          <ReceiveBudgetContext.Provider value={budget}>
            <ReactionRendererContext.Provider value={renderer}>
              <ReactChip reacts={x} viewer="bob" onUnplayedSeen={onUnplayedSeen} />
            </ReactionRendererContext.Provider>
          </ReceiveBudgetContext.Provider>
        </StartPacerContext.Provider>
      </ScrollGateContext.Provider>
    );
    const view = renderWithReactions(chip(r));
    return { renderer, budget, onUnplayedSeen, update: (x: ChatViewReacts) => view.rerender(chip(x)) };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setReactionConfig(RULES);
    gate = createScrollGate(800, null);
    pacer = createStartPacer(RULES.startStaggerMs);
  });
  afterEach(() => vi.useRealTimers());

  /** `n` of my messages' pills on one page, each with an unplayed tap, sharing the gate, the pacer, the renderer and the share. */
  function mountMany(n: number, renderer = new FakeRenderer(), budget = createReceiveBudget()) {
    const onUnplayedSeen = vi.fn();
    renderWithReactions(
      <ScrollGateContext.Provider value={gate}>
        <StartPacerContext.Provider value={pacer}>
          <ReceiveBudgetContext.Provider value={budget}>
            <ReactionRendererContext.Provider value={renderer}>
              {Array.from({ length: n }, (_, i) => (
                <ReactChip key={i} reacts={reacts({ reactKey: 'heart', rev: i + 1, at: Date.now() })} viewer="bob" onUnplayedSeen={onUnplayedSeen} />
              ))}
            </ReactionRendererContext.Provider>
          </ReceiveBudgetContext.Provider>
        </StartPacerContext.Provider>
      </ScrollGateContext.Provider>,
    );
    return { renderer, budget, onUnplayedSeen };
  }

  it('stagger: plays held back by a fast scroll start one at a time, 80 ms apart, not all at once when it stops', () => {
    const { renderer } = mountMany(6);
    showPill(1);
    for (let i = 0; i < 10; i += 1) { fast(); wait(16); }
    expect(renderer.plays).toHaveLength(0);
    wait(84); // 100 ms after the last fast step: the first turn
    expect(renderer.plays).toHaveLength(1);
    for (let k = 2; k <= 6; k += 1) {
      wait(79);
      expect(renderer.plays).toHaveLength(k - 1);
      wait(1);
      expect(renderer.plays).toHaveLength(k);
    }
  });

  it('stagger: a pill scrolled away while it waits its turn gives the turn up (no play, not marked played)', () => {
    const { renderer, onUnplayedSeen } = mountMany(3);
    showPill(1);
    wait(100);
    expect(renderer.plays).toHaveLength(1);
    showPill(0);
    wait(1_000);
    expect(renderer.plays).toHaveLength(1);
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
  });

  it('stagger: a fast scroll while a pill waits its turn holds it back again', () => {
    const { renderer } = mountMany(2);
    showPill(1);
    wait(100);
    expect(renderer.plays).toHaveLength(1);
    wait(40);
    fast(); // 40 ms before the second turn
    wait(40);
    expect(renderer.plays).toHaveLength(1);
    wait(59);
    expect(renderer.plays).toHaveLength(1);
    wait(1); // 100 ms after the fast step
    expect(renderer.plays).toHaveLength(2);
  });

  it('REACTION_START_STAGGER_MS=0: every held-back play starts together (#279 before the stagger)', () => {
    pacer = createStartPacer(0);
    const { renderer } = mountMany(6);
    showPill(1);
    wait(100);
    expect(renderer.plays).toHaveLength(6);
  });

  it('9b: no new play while the thread scrolls at 800 px/s or more; it starts 100 ms after the last fast step', () => {
    const { renderer, onUnplayedSeen } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    for (let i = 0; i < 20; i += 1) { fast(); wait(16); }
    expect(renderer.plays).toHaveLength(0);
    expect(onUnplayedSeen).not.toHaveBeenCalled();
    // The scroll stopped 16 ms ago (the last fast step): 84 ms more, not 100.
    wait(83);
    expect(renderer.plays).toHaveLength(0);
    wait(1);
    expect(renderer.plays).toHaveLength(1);
  });

  it('9b: a slow reading scroll never holds a play back', () => {
    const { renderer } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    for (let i = 0; i < 6; i += 1) { slow(); wait(16); } // 96 ms of reading
    expect(renderer.plays).toHaveLength(0);
    slow();
    wait(4);
    expect(renderer.plays).toHaveLength(1);
  });

  it('9c: the dwell starts when the scroll gets slow, not when it stops, and runs with the settle', () => {
    const { renderer } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    fast();
    // Still scrolling, slowly, the whole time: the play starts 100 ms after the last fast step, not 100 + 100.
    for (let i = 0; i < 6; i += 1) { wait(16); slow(); }
    wait(3);
    expect(renderer.plays).toHaveLength(0);
    wait(1);
    expect(renderer.plays).toHaveLength(1);
  });

  it('9c: the pill must stay half seen for 100 ms; dropping below half starts the dwell again', () => {
    const { renderer } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(0.6);
    wait(60);
    showPill(0.4);
    wait(60);
    showPill(0.6);
    wait(99);
    expect(renderer.plays).toHaveLength(0);
    wait(1);
    expect(renderer.plays).toHaveLength(1);
  });

  it('9c: a fast scroll during the dwell starts it again', () => {
    const { renderer } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    wait(80);
    fast();
    wait(99);
    expect(renderer.plays).toHaveLength(0);
    wait(1);
    expect(renderer.plays).toHaveLength(1);
  });

  it('19: a play whose pill is fully off screen 100 ms stops, frees its slot and never plays again', () => {
    const { renderer, budget, onUnplayedSeen } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    wait(100);
    expect(renderer.plays).toHaveLength(1);
    expect(budget.stats().active.small).toBe(1);
    showPill(0);
    wait(99);
    expect(renderer.stopped).toBe(0);
    wait(1);
    expect(renderer.stopped).toBe(1);
    expect(budget.stats().active.small).toBe(0);
    showPill(1);
    wait(1_000);
    expect(renderer.plays).toHaveLength(1);
    expect(onUnplayedSeen).toHaveBeenCalledTimes(1);
  });

  it('19: a short trip off screen (an overscroll bounce) does not cut the play', () => {
    const { renderer, budget } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    showPill(1);
    wait(100);
    showPill(0);
    wait(60);
    showPill(0.3);
    wait(500);
    expect(renderer.stopped).toBe(0);
    expect(budget.stats().active.small).toBe(1);
  });

  it('REACTION_SCROLL_RULES=0: plays as soon as half of it is seen, even while scrolling fast, and runs off screen (the old rules)', () => {
    setReactionConfig({ ...RULES, scrollRules: false });
    const { renderer } = mountRules(reacts({ reactKey: 'heart', rev: 7, at: Date.now() }));
    fast();
    showPill(1);
    expect(renderer.plays).toHaveLength(1);
    showPill(0);
    wait(1_000);
    expect(renderer.stopped).toBe(0);
  });

  it('the page gate measures each scroll box from its own scroll events', () => {
    let now = 0;
    const box = document.createElement('div');
    document.body.append(box);
    const page = createScrollGate(800, document, () => now);
    const scrollTo = (top: number, at: number) => {
      now = at;
      Object.defineProperty(box, 'scrollTop', { value: top, configurable: true });
      box.dispatchEvent(new Event('scroll'));
    };
    try {
      scrollTo(0, 0);
      scrollTo(10, 100); // 100 px/s
      expect(page.lastFastAt()).toBe(-Infinity);
      scrollTo(60, 120); // 50 px in 20 ms = 2500 px/s
      expect(page.lastFastAt()).toBe(120);
      page.dispose();
      scrollTo(500, 130);
      expect(page.lastFastAt()).toBe(120);
    } finally {
      box.remove();
    }
  });
});

describe('rest after a received play follows the load when it ends (18)', () => {
  const REST = { ...DEFAULT_REACTION_CONFIG, scrollRules: false };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setReactionConfig(REST);
  });
  afterEach(() => vi.useRealTimers());

  /** Plays rev 7 to its end with this load, puts rev 8 waiting, and says how long the pill rested before playing it. */
  async function restAfter(load: { busy?: number; held?: number }, config = REST) {
    setReactionConfig(config);
    const renderer = new FakeRenderer();
    const budget = createReceiveBudget({ small: 32, big: 1 });
    for (let i = 0; i < (load.held ?? 0); i += 1) budget.take('small');
    const chip = (x: ChatViewReacts) => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          <ReactChip reacts={x} viewer="bob" onUnplayedSeen={() => undefined} />
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(chip(reacts({ reactKey: 'heart', rev: 7, at: Date.now() })));
    showPill(1);
    renderer.busy = load.busy ?? 0;
    await act(async () => renderer.plays[0]!.finish('ended'));
    view.rerender(chip(reacts({ reactKey: 'heart', rev: 8, at: Date.now() })));
    for (let ms = 0; ms <= 5_000; ms += 10) {
      if (renderer.plays.length === 2) return ms;
      act(() => { vi.advanceTimersByTime(10); });
    }
    return null;
  }

  it('calm workers: REST_MIN (300 ms)', async () => {
    expect(await restAfter({ busy: 0 })).toBe(300);
  });

  it('workers over 70% busy: the most (2 s)', async () => {
    expect(await restAfter({ busy: 0.8 })).toBe(2_000);
  });

  it('the received share 75% used (24 of 32 small): the most (2 s)', async () => {
    expect(await restAfter({ held: 24 })).toBe(2_000);
  });

  it('between: a straight line (workers 35% busy = half of 0.7 → 1150 ms)', async () => {
    expect(await restAfter({ busy: 0.35 })).toBe(1_150);
  });

  it('REACTION_RECEIVE_COOLDOWN_MS=0: no rest, whatever the load', async () => {
    expect(await restAfter({ busy: 1, held: 30 }, { ...REST, receiveCooldownMs: 0 })).toBe(0);
  });

  it('REACTION_ADAPTIVE_REST=0: always REACTION_RECEIVE_COOLDOWN_MS (the old rest)', async () => {
    expect(await restAfter({ busy: 0 }, { ...REST, adaptiveRest: false })).toBe(2_000);
  });
});

describe('the count bumps when it grows', () => {
  const totalOf = (view: { getByTestId(id: string): HTMLElement }) => view.getByTestId('react-total');
  const counted = (n: number, unplayed?: ChatViewReacts['unplayed']): ChatViewReacts => ({
    rows: [{ userId: 'alice', reactKey: 'heart', count: n }], pending: false, failed: false, unplayed,
  });

  function mountCount(r: ChatViewReacts) {
    const renderer = new FakeRenderer();
    const budget = createReceiveBudget();
    const take = vi.spyOn(budget, 'take');
    const chip = (x: ChatViewReacts) => (
      <ReceiveBudgetContext.Provider value={budget}>
        <ReactionRendererContext.Provider value={renderer}>
          <ReactChip reacts={x} viewer="bob" onUnplayedSeen={() => undefined} />
        </ReactionRendererContext.Provider>
      </ReceiveBudgetContext.Provider>
    );
    const view = renderWithReactions(chip(r));
    return { view, renderer, take, update: (x: ChatViewReacts) => view.rerender(chip(x)) };
  }

  it('not on the first draw; once per increase; never through the renderer, the workers or the received share', () => {
    const { view, renderer, take, update } = mountCount(counted(4));
    expect(totalOf(view).classList.contains('chat-react-bump')).toBe(false);
    update(counted(5));
    const first = totalOf(view);
    expect(first.classList.contains('chat-react-bump')).toBe(true);
    update(counted(6));
    // A new span: its CSS animation plays again.
    expect(totalOf(view)).not.toBe(first);
    expect(totalOf(view).classList.contains('chat-react-bump')).toBe(true);
    expect(renderer.plays).toHaveLength(0);
    expect(take).not.toHaveBeenCalled();
  });

  it('a pill resting after a received play still bumps its count', async () => {
    setReactionConfig({ ...NO_COOLDOWN, receiveCooldownMs: 2_000 });
    const { view, renderer, take, update } = mountCount(counted(4, { reactKey: 'heart', rev: 7 }));
    showPill(1);
    await act(async () => renderer.plays[0]!.finish('ended'));
    update(counted(9, { reactKey: 'heart', rev: 8 }));
    expect(totalOf(view).classList.contains('chat-react-bump')).toBe(true);
    expect(renderer.plays).toHaveLength(1);
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('a shrinking count does not bump; REACTION_COUNT_BUMP=0 never does', () => {
    const { view, update } = mountCount(counted(4));
    update(counted(3));
    expect(totalOf(view).classList.contains('chat-react-bump')).toBe(false);
    cleanup();
    setReactionConfig({ ...NO_COOLDOWN, countBump: false });
    const off = mountCount(counted(4));
    off.update(counted(5));
    expect(totalOf(off.view).classList.contains('chat-react-bump')).toBe(false);
  });
});

describe('receiver plays what the sender saw: a click or a long press', () => {
  it('a click plays Telegram Web\'s tap on the icon (around + center)', () => {
    assets.urls.set('heart/around.json', '/assets/heart/around.json');
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 7 }));
    showPill(1);
    expect(renderer.plays.map((p) => p.req.file)).toEqual(['around.json', 'center.json']);
    expect(document.querySelector('[data-testid=reaction-burst]')).toBeNull();
    expect(onUnplayedSeen).toHaveBeenCalledWith(7);
  });

  it('a long press plays the big play over the pill, and it leaves when it ends', async () => {
    assets.urls.set('heart/effect.json', '/assets/heart/effect.json');
    const { renderer, onUnplayedSeen } = mount(reacts({ reactKey: 'heart', rev: 9, effect: 'big' }));
    showPill(1);
    expect(document.querySelector('[data-testid=reaction-burst]')).not.toBeNull();
    expect(renderer.plays.map((p) => p.req)).toMatchObject([{ reactKey: 'heart', file: 'effect.json', size: 'big' }]);
    expect(onUnplayedSeen).toHaveBeenCalledWith(9);
    await act(async () => { for (const p of renderer.plays) p.finish('ended'); });
    expect(document.querySelector('[data-testid=reaction-burst]')).toBeNull();
  });
});

describe('a received long press puts the message in the spotlight', () => {
  it('the big play asks for the spotlight once; a click and my own long press do not', () => {
    assets.urls.set('heart/effect.json', '/assets/heart/effect.json');
    const onSpotlight = vi.fn();
    const chip = (r: ChatViewReacts, flash: { reactKey: string; size: 'small' | 'big'; nonce: number } | null = null) => (
      <ReactionRendererContext.Provider value={new FakeRenderer()}>
        <ReactChip reacts={r} viewer="bob" flash={flash} onUnplayedSeen={() => undefined} onSpotlight={onSpotlight} />
      </ReactionRendererContext.Provider>
    );
    const view = renderWithReactions(chip(reacts({ reactKey: 'heart', rev: 7 })));
    showPill(1);
    expect(onSpotlight).not.toHaveBeenCalled();
    view.rerender(chip(reacts(null), { reactKey: 'heart', size: 'big', nonce: 1 }));
    expect(onSpotlight).not.toHaveBeenCalled();
    view.rerender(chip(reacts({ reactKey: 'heart', rev: 9, effect: 'big' })));
    showPill(1);
    expect(onSpotlight).toHaveBeenCalledTimes(1);
  });

  it('the bubble is lit while the ring plays and goes back when it ends', () => {
    assets.urls.set('heart/effect.json', '/assets/heart/effect.json');
    const message: ChatViewMessage = {
      key: 's-1', convId: 2, seq: 1, sender: 'bob', body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null,
      reacts: reacts(undefined), reactionRev: 9,
    };
    const snapshot: ChatViewSnapshot = { state: 'online', user: 'bob', server: 's', node: 'n', conversations: [2], messages: [message] };
    const { lane } = laneWith([{ serverId: 1, rev: 9, effect: 'big' }]);
    renderWithReactions(
      <ReactionRendererContext.Provider value={new FakeRenderer()}>
        <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
          busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act: async () => true, send: async () => undefined, sendFile: async () => undefined }}
          onBack={() => undefined} reacts={lane} />
      </ReactionRendererContext.Provider>,
    );
    const bubble = document.querySelector('.chat-bubble')!;
    expect(bubble.hasAttribute('data-spotlight')).toBe(false);
    showPill(1);
    expect(bubble.hasAttribute('data-spotlight')).toBe(true);
    // The spring and the sheen end first: still lit until the halo is done.
    fireEvent.animationEnd(bubble, { animationName: 'chat-spot-spring' });
    fireEvent.animationEnd(bubble, { animationName: 'chat-spot-sheen' });
    expect(bubble.hasAttribute('data-spotlight')).toBe(true);
    fireEvent.animationEnd(bubble, { animationName: 'chat-spot-halo' });
    expect(bubble.hasAttribute('data-spotlight')).toBe(false);
  });
});

/** The page's lane for user bob, with the pulls the chat process says it applied given at once: the unplayed tap is live data (spec 5.6). */
function laneWith(saved: { serverId: number; rev: number; effect?: 'big' }[], markPlayed = vi.fn()) {
  const lane = createPageReacts({ storage: null, transmit: () => undefined, markPlayed, schedule: () => () => undefined, now: () => Date.now(), newId: () => 'r1' });
  lane.identity({ user: 'bob', device: 'd1' });
  for (const e of saved) {
    lane.event({ type: 'reactsApplied', applied: [{ conv: 2, serverId: e.serverId, rev: e.rev, added: ['heart'], ...(e.effect && { effect: e.effect }) }] });
  }
  return { lane, markPlayed };
}

describe('receiver in the browser thread', () => {
  // Which taps animate on whose message is the store's call (foldLogRows): a tap it reported as added plays on any pill.
  it('an unplayed tap the chat process reported is marked played through the lane, on my message and on another\'s', () => {
    const message = (seq: number, sender: string): ChatViewMessage => ({
      key: `s-${seq}`, convId: 2, seq, sender, body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null,
      reacts: reacts(undefined), reactionRev: 6,
    });
    const act = vi.fn(async () => true);
    const { lane, markPlayed } = laneWith([{ serverId: 1, rev: 6 }, { serverId: 2, rev: 6 }]);
    const snapshot: ChatViewSnapshot = { state: 'online', user: 'bob', server: 's', node: 'n', conversations: [2], messages: [message(1, 'bob'), message(2, 'alice')] };
    renderWithReactions(
      <ReactionRendererContext.Provider value={new FakeRenderer()}>
        <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
          busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act, send: async () => undefined, sendFile: async () => undefined }}
          onBack={() => undefined} reacts={lane} />
      </ReactionRendererContext.Provider>,
    );
    showPill(1);
    expect(markPlayed.mock.calls).toEqual([[2, 1, 6], [2, 2, 6]]);
    expect(act).not.toHaveBeenCalled();
  });
});

describe('my own tap on an emoji the pill does not show', () => {
  it('a small tap past the pill\'s 3 icons floats over the pill, and once it ends a received play on that pill plays', async () => {
    const renderer = new FakeRenderer();
    assets.urls.set('wow/center.json', '/assets/wow/center.json');
    const four = (unplayed: ChatViewReacts['unplayed']): ChatViewReacts => ({
      rows: [
        { userId: 'alice', reactKey: 'heart', count: 4 }, { userId: 'alice', reactKey: 'like', count: 3 },
        { userId: 'alice', reactKey: 'haha', count: 2 }, { userId: 'bob', reactKey: 'wow', count: 1 },
      ],
      pending: false, failed: false, unplayed,
    });
    const chip = (r: ChatViewReacts, flash: { reactKey: string; size: 'small' | 'big'; nonce: number } | null) => (
      <ReactionRendererContext.Provider value={renderer}>
        <ReactChip reacts={r} viewer="bob" flash={flash} onUnplayedSeen={() => undefined} />
      </ReactionRendererContext.Provider>
    );
    // I tapped 'wow', 4th on the pill: it plays above the pill.
    const view = renderWithReactions(chip(four(null), { reactKey: 'wow', size: 'small', nonce: 1 }));
    showPill(1);
    expect(renderer.plays.map((p) => p.req.reactKey)).toEqual(['wow']);
    expect(view.getByTestId('reaction-float')).toBeTruthy();
    // My play ends; Alice's tap on 'heart' arrives and plays on its icon.
    await act(async () => renderer.plays[0]!.finish('ended'));
    expect(view.queryByTestId('reaction-float')).toBeNull();
    view.rerender(chip(four({ reactKey: 'heart', rev: 7 }), { reactKey: 'wow', size: 'small', nonce: 1 }));
    expect(renderer.plays.map((p) => p.req.reactKey)).toEqual(['wow', 'heart']);
  });
});

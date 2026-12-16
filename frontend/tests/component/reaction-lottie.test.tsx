import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { StaticRenderer } from '../../src/renderer/lib/reaction-anim/core/renderer-factory';
import { ReactionRendererContext } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { ReactionLottie, type ReactionLottieProps } from '../../src/renderer/features/chat/presentation/reactions/components/ReactionLottie';
import { FrameCatalogue } from '../../src/renderer/features/chat/presentation/reactions/components/ReactIcon';
import { ReactPartSourceContext, type ReactPartSource } from '../../src/renderer/features/chat/presentation/reactions/part-source';
import type { ChatViewReact } from '../../src/shared/domain/chat-view';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/lib/reaction-anim/assets/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

// The web build's inlined files (bundled-inline.web.ts); the desktop's stub has none, so most tests leave this empty.
const inline = vi.hoisted(() => ({ texts: new Map<string, string>() }));
vi.mock('../../src/renderer/lib/reaction-anim/assets/bundled-inline', () => ({
  bundledText: (key: string, file: string) => inline.texts.get(`${key}/${file}`) ?? null,
  bundledImageUrl: () => null,
}));

const has = (...files: string[]) => { for (const f of files) assets.urls.set(`heart/${f}`, `/assets/heart/${f}`); };

interface FakePlay { req: PlayRequest; stop: ReturnType<typeof vi.fn>; finish(outcome: PlayResult['outcome']): void }

/** Records every play; each one mounts a marker in the host like a real renderer would, and ends when the test says. */
class FakeRenderer implements ReactionRenderer {
  readonly kind = 'css';
  readonly plays: FakePlay[] = [];
  refuse = false;
  /** Set: each play's `drawn` waits for the test to call `draw()` on it, like a worker still loading its wasm. */
  withDrawn = false;
  draws: Array<() => void> = [];
  play(req: PlayRequest): PlayHandle | null {
    if (this.refuse) return null;
    const surface = document.createElement('i');
    surface.dataset.file = req.file;
    req.host.append(surface);
    let resolve!: (r: PlayResult) => void;
    const done = new Promise<PlayResult>((r) => { resolve = r; });
    const finish = (outcome: PlayResult['outcome']) => { surface.remove(); resolve({ outcome, frames: 1, ms: 1 }); };
    const stop = vi.fn(() => finish('stopped'));
    this.plays.push({ req, stop, finish });
    if (!this.withDrawn) return { stop, done };
    return { stop, done, drawn: new Promise<void>((r) => { this.draws.push(r); }) };
  }
  stats() { return { small: 0, big: 0, refused: 0, failed: 0 }; }
  dispose() {}
}

function mount(renderer: ReactionRenderer, props: Partial<ReactionLottieProps> = {}) {
  const onDone = vi.fn();
  const all: ReactionLottieProps = { reactKey: 'heart', size: 20, clip: null, onDone, ...props };
  const view = render(<ReactionRendererContext.Provider value={renderer}><ReactionLottie {...all} /></ReactionRendererContext.Provider>);
  const rerender = (over: Partial<ReactionLottieProps>) =>
    view.rerender(<ReactionRendererContext.Provider value={renderer}><ReactionLottie {...all} {...over} /></ReactionRendererContext.Provider>);
  return { ...view, onDone, rerender };
}

const host = () => screen.queryByTestId('reaction-lottie-host');
const icon = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-react-key="heart"]')!.parentElement!;
const visible = (h: HTMLElement | null) => h !== null && !h.hidden;

afterEach(() => {
  cleanup();
  assets.urls.clear();
  inline.texts.clear();
  vi.restoreAllMocks();
});

describe('ReactionLottie', () => {
  it('static when clip null', () => {
    has('idle.webp', 'center.json');
    const fake = new FakeRenderer();
    const { container } = mount(fake);
    expect(fake.plays).toHaveLength(0);
    expect(visible(host())).toBe(false);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/assets/heart/idle.webp');
    expect(icon(container).style.visibility).not.toBe('hidden');
  });

  it('a bundled clip the build carries inside the JS (web) plays from that JSON, so the worker fetches nothing', () => {
    has('idle.webp', 'hover.json');
    inline.texts.set('heart/hover.json', '{"v":"5","inline":1}');
    const fake = new FakeRenderer();
    mount(fake, { clip: 'hover' });
    expect(fake.plays).toHaveLength(1);
    expect(fake.plays[0]!.req).toMatchObject({ file: 'hover.json', src: '/assets/heart/hover.json', data: '{"v":"5","inline":1}' });
  });

  it('keeps the still showing until the renderer has drawn the first frame (a cold worker loading its wasm shows no blank)', async () => {
    has('idle.webp', 'hover.json');
    const fake = new FakeRenderer();
    fake.withDrawn = true;
    const { container } = mount(fake, { clip: 'hover' });
    expect(fake.plays).toHaveLength(1);
    expect(visible(host())).toBe(true);
    await act(async () => {});
    expect(icon(container).style.visibility).not.toBe('hidden');
    await act(async () => { fake.draws[0]!(); });
    expect(icon(container).style.visibility).toBe('hidden');
  });

  it('host shown while playing, hidden on ended', async () => {
    has('idle.webp', 'center.json');
    const fake = new FakeRenderer();
    const { container, onDone } = mount(fake, { clip: 'center' });
    expect(fake.plays).toHaveLength(1);
    expect(fake.plays[0]!.req).toMatchObject({ reactKey: 'heart', file: 'center.json', src: '/assets/heart/center.json', width: 20, height: 20, size: 'small', loop: false });
    expect(fake.plays[0]!.req.host).toBe(host());
    expect(visible(host())).toBe(true);
    // A renderer that cannot say when it drew (no `drawn`) covers the still as soon as its play is taken.
    await act(async () => {});
    expect(icon(container).style.visibility).toBe('hidden');
    // The component never makes a drawing surface itself: only the renderer's marker is in the host.
    expect(container.querySelector('canvas')).toBeNull();
    expect(host()!.children).toHaveLength(1);

    await act(async () => { fake.plays[0]!.finish('ended'); });
    expect(visible(host())).toBe(false);
    expect(icon(container).style.visibility).not.toBe('hidden');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('hover plays hover.json and passes loop through', () => {
    has('hover.json');
    const fake = new FakeRenderer();
    mount(fake, { clip: 'hover', loop: true, size: 32 });
    expect(fake.plays.map((p) => p.req)).toMatchObject([{ file: 'hover.json', loop: true, width: 32, height: 32, size: 'small' }]);
  });

  it('missing file → static + onDone failed', () => {
    has('idle.webp');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = new FakeRenderer();
    const { container, onDone } = mount(fake, { clip: 'center' });
    expect(fake.plays).toHaveLength(0);
    expect(visible(host())).toBe(false);
    expect(icon(container).style.visibility).not.toBe('hidden');
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('failed');
    expect(warn).toHaveBeenCalled();
  });

  it('unmount mid-play calls stop', () => {
    has('center.json');
    const fake = new FakeRenderer();
    const { unmount, onDone } = mount(fake, { clip: 'center' });
    expect(fake.plays).toHaveLength(1);
    expect(() => unmount()).not.toThrow();
    expect(fake.plays[0]!.stop).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('clip change stops the running play and starts the new one', async () => {
    has('hover.json', 'center.json');
    const fake = new FakeRenderer();
    const { rerender } = mount(fake, { clip: 'hover', loop: true });
    rerender({ clip: 'center', loop: false });
    expect(fake.plays[0]!.stop).toHaveBeenCalledTimes(1);
    expect(fake.plays.map((p) => p.req.file)).toEqual(['hover.json', 'center.json']);
    expect(visible(host())).toBe(true);
    rerender({ clip: null });
    expect(fake.plays[1]!.stop).toHaveBeenCalledTimes(1);
    await act(async () => undefined);
    expect(visible(host())).toBe(false);
  });

  it('tap plays Telegram Web\'s around (104 px) under center (1.9× the icon), small, ending when both end', async () => {
    has('around.json', 'center.json', 'effect.json');
    const fake = new FakeRenderer();
    const { onDone } = mount(fake, { clip: 'tap', size: 14 });
    expect(fake.plays.map((p) => p.req)).toMatchObject([
      { file: 'around.json', width: 104, height: 104, size: 'small' },
      { file: 'center.json', width: 26, height: 26, size: 'small' },
    ]);
    expect(fake.plays[0]!.req.group).toBeUndefined();
    expect(host()!.style.width).toBe('104px');
    await act(async () => { fake.plays[1]!.finish('ended'); });
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => { fake.plays[0]!.finish('ended'); });
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('tap draws on the page body, not in the row, and keeps the still icon under the play', () => {
    has('idle.webp', 'around.json', 'center.json');
    const fake = new FakeRenderer();
    const { container } = mount(fake, { clip: 'tap', size: 14 });
    expect(visible(host())).toBe(true);
    expect(container.contains(host())).toBe(false);
    expect(host()!.parentElement).toBe(document.body);
    expect(icon(container).style.visibility).not.toBe('hidden');
  });

  it('tap without around still plays center at the tap size', () => {
    has('center.json');
    const fake = new FakeRenderer();
    mount(fake, { clip: 'tap', size: 14 });
    expect(fake.plays.map((p) => p.req)).toMatchObject([{ file: 'center.json', width: 26 }]);
  });

  it('big plays effect+activate in one group', async () => {
    has('effect.json', 'activate.json', 'center.json');
    const fake = new FakeRenderer();
    const { onDone } = mount(fake, { clip: 'big' });
    expect(fake.plays.map((p) => p.req.file)).toEqual(['effect.json', 'activate.json']);
    const [effect, activate] = fake.plays.map((p) => p.req);
    expect(effect!.size).toBe('big');
    expect(activate!.size).toBe('big');
    expect(effect!.group).toBeTruthy();
    expect(activate!.group).toBe(effect!.group);
    expect(activate!.host).toBe(effect!.host);
    expect(effect!.width).toBeGreaterThan(20);
    expect(activate!.width).toBe(effect!.width);

    await act(async () => { fake.plays[0]!.finish('ended'); });
    expect(visible(host())).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => { fake.plays[1]!.finish('ended'); });
    expect(visible(host())).toBe(false);
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('two big plays get different groups', () => {
    has('effect.json', 'activate.json');
    const fake = new FakeRenderer();
    const { rerender } = mount(fake, { clip: 'big' });
    rerender({ clip: null });
    rerender({ clip: 'big' });
    expect(fake.plays).toHaveLength(4);
    expect(fake.plays[2]!.req.group).not.toBe(fake.plays[0]!.req.group);
  });

  it('big falls back to center when effect missing', () => {
    has('activate.json', 'center.json');
    const fake = new FakeRenderer();
    mount(fake, { clip: 'big' });
    expect(fake.plays.map((p) => p.req)).toMatchObject([{ file: 'center.json', size: 'big' }]);
    expect(fake.plays[0]!.req.width).toBeGreaterThan(20);
  });

  it('renderer.play returns null → static, no throw', () => {
    has('idle.webp', 'center.json');
    const fake = new FakeRenderer();
    fake.refuse = true;
    let result!: ReturnType<typeof mount>;
    expect(() => { result = mount(fake, { clip: 'center' }); }).not.toThrow();
    expect(visible(host())).toBe(false);
    expect(icon(result.container).style.visibility).not.toBe('hidden');
    expect(result.onDone).toHaveBeenCalledWith('failed');
  });

  it('big: activate refused after effect started → effect stopped, static, failed', () => {
    has('effect.json', 'activate.json');
    const fake = new FakeRenderer();
    const play = fake.play.bind(fake);
    vi.spyOn(fake, 'play').mockImplementation((r) => (r.file === 'activate.json' ? null : play(r)));
    const { onDone } = mount(fake, { clip: 'big' });
    expect(fake.plays).toHaveLength(1);
    expect(fake.plays[0]!.stop).toHaveBeenCalledTimes(1);
    expect(visible(host())).toBe(false);
    expect(onDone).toHaveBeenCalledWith('failed');
  });

  it('renderer.play throws → static, failed, logged once', () => {
    has('center.json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = new FakeRenderer();
    vi.spyOn(fake, 'play').mockImplementation(() => { throw new Error('boom'); });
    let result!: ReturnType<typeof mount>;
    expect(() => { result = mount(fake, { clip: 'center' }); }).not.toThrow();
    expect(visible(host())).toBe(false);
    expect(result.onDone).toHaveBeenCalledWith('failed');
    result.rerender({ clip: null });
    result.rerender({ clip: 'center' });
    expect(result.onDone).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.filter((c) => c[0] === 'reaction-lottie-failed')).toHaveLength(1);
  });

  it('works with StaticRenderer', () => {
    has('idle.webp', 'center.json', 'effect.json', 'activate.json');
    const { container, onDone, rerender } = mount(new StaticRenderer(), { clip: 'center' });
    expect(visible(host())).toBe(false);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/assets/heart/idle.webp');
    expect(onDone).toHaveBeenCalledWith('failed');
    rerender({ clip: 'big' });
    expect(onDone).toHaveBeenCalledTimes(2);
  });
});

describe('ReactionLottie, parts the device downloaded', () => {
  const SHA = 'cd'.repeat(32);
  const row = (parts: ChatViewReact['parts']): ChatViewReact => ({ id: 'h', key: 'heart', name: 'heart', ownerId: null, rev: 1, deleted: false, stillMediaId: null, parts });
  const source = (over: Partial<ReactPartSource> = {}): ReactPartSource & { missingCalls: unknown[][] } => {
    const missingCalls: unknown[][] = [];
    return { url: (lp) => `media://${lp}`, text: async () => '{"v":"5"}', missing: (k, p, o) => { missingCalls.push(o ? [k, p, o] : [k, p]); }, ...over, missingCalls };
  };
  const mountWith = (fake: ReactionRenderer, src: ReactPartSource, rows: ChatViewReact[], props: Partial<ReactionLottieProps> = {}) => {
    const onDone = vi.fn();
    const view = render(
      <ReactionRendererContext.Provider value={fake}>
        <ReactPartSourceContext.Provider value={src}>
          <FrameCatalogue.Provider value={rows}><ReactionLottie reactKey="heart" size={20} clip={null} onDone={onDone} {...props} /></FrameCatalogue.Provider>
        </ReactPartSourceContext.Provider>
      </ReactionRendererContext.Provider>,
    );
    return { ...view, onDone };
  };

  it('a clip with no localPath plays nothing, keeps the still, reports react.part_missing, and never waits or throws', () => {
    has('hover.json'); // the build bundles it, but the row says the server replaced it: not downloaded yet
    const fake = new FakeRenderer();
    const src = source();
    const { onDone, container } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip: 'hover' });
    expect(fake.plays).toHaveLength(0);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('failed');
    expect(visible(host())).toBe(false);
    expect(container.querySelector('[data-react-key="heart"]')).not.toBeNull();
    expect(src.missingCalls).toEqual([['heart', 'hover']]);
  });

  it('a clip with a localPath hands the renderer the JSON text as data (src names it)', async () => {
    const fake = new FakeRenderer();
    const texts: string[] = [];
    const src = source({ text: async (lp) => { texts.push(lp); return '{"v":"5","fr":60}'; } });
    const { onDone } = mountWith(fake, src, [row({ center: `r/${SHA}` })], { clip: 'center' });
    expect(fake.plays).toHaveLength(0); // the text is read first
    await act(async () => undefined);
    expect(texts).toEqual([`r/${SHA}`]);
    expect(fake.plays).toHaveLength(1);
    expect(fake.plays[0]!.req).toMatchObject({ file: 'center.json', src: `media://r/${SHA}`, data: '{"v":"5","fr":60}' });
    expect(visible(host())).toBe(true);
    await act(async () => { fake.plays[0]!.finish('ended'); });
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('web: a renderer that reads parts itself gets src r/<sha256>, no data, and the page reads no text', () => {
    const fake = Object.assign(new FakeRenderer(), { readsParts: true });
    const text = vi.fn();
    mountWith(fake, source({ text, workerReads: true }), [row({ center: `r/${SHA}` })], { clip: 'center' });
    expect(fake.plays).toHaveLength(1); // started at once: nothing to read first
    expect(fake.plays[0]!.req).toMatchObject({ file: 'center.json', src: `r/${SHA}` });
    expect(fake.plays[0]!.req).not.toHaveProperty('data');
    expect(text).not.toHaveBeenCalled();
  });

  it('web: a renderer that does not read parts (bench kinds) still gets the text', async () => {
    const fake = new FakeRenderer();
    const text = vi.fn(async () => '{"v":"5"}');
    mountWith(fake, source({ text, workerReads: true }), [row({ center: `r/${SHA}` })], { clip: 'center' });
    await act(async () => undefined);
    expect(text).toHaveBeenCalledWith(`r/${SHA}`);
    expect(fake.plays[0]!.req).toMatchObject({ data: '{"v":"5"}' });
  });

  it('a bundled: part plays from the build\'s URL with no data and no text read', () => {
    has('center.json');
    const fake = new FakeRenderer();
    const text = vi.fn();
    mountWith(fake, source({ text }), [row({ center: 'bundled:heart/center' })], { clip: 'center' });
    expect(fake.plays[0]!.req).toMatchObject({ file: 'center.json', src: '/assets/heart/center.json' });
    expect(fake.plays[0]!.req).not.toHaveProperty('data');
    expect(text).not.toHaveBeenCalled();
  });

  it('a part whose text cannot be read fails the play and keeps the still (no throw)', async () => {
    const fake = new FakeRenderer();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { onDone } = mountWith(fake, source({ text: () => Promise.reject(new Error('gone')) }), [row({ center: `r/${SHA}` })], { clip: 'center' });
    await act(async () => undefined);
    expect(fake.plays).toHaveLength(0);
    expect(onDone).toHaveBeenCalledWith('failed');
  });

  it('a downloaded part whose text cannot be read is reported as a missing file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const src = source({ text: () => Promise.reject(new Error('gone')) });
    mountWith(new FakeRenderer(), src, [row({ center: `r/${SHA}` })], { clip: 'center' });
    await act(async () => undefined);
    expect(src.missingCalls.filter((c) => c.length === 3)).toEqual([['heart', 'center', { missingFile: true }]]);
  });

  it('web: a play the worker could not read fails, and its downloaded parts are reported as missing files', async () => {
    const fake = Object.assign(new FakeRenderer(), { readsParts: true });
    const src = source({ workerReads: true });
    const { onDone } = mountWith(fake, src, [row({ center: `r/${SHA}` })], { clip: 'center' });
    await act(async () => { fake.plays[0]!.finish('failed'); });
    expect(onDone).toHaveBeenCalledWith('failed');
    expect(src.missingCalls.filter((c) => c.length === 3)).toEqual([['heart', 'center', { missingFile: true }]]);
  });

  it('leaving before the text arrives starts nothing', async () => {
    const fake = new FakeRenderer();
    let release!: (t: string) => void;
    const { unmount, onDone } = mountWith(fake, source({ text: () => new Promise((r) => { release = r; }) }), [row({ center: `r/${SHA}` })], { clip: 'center' });
    unmount();
    await act(async () => { release('{}'); });
    expect(fake.plays).toHaveLength(0);
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('ReactionLottie, a clip that is not downloaded (react asset sync)', () => {
  const SHA = 'cd'.repeat(32);
  const row = (parts: ChatViewReact['parts']): ChatViewReact => ({ id: 'h', key: 'heart', name: 'heart', ownerId: null, rev: 1, deleted: false, stillMediaId: null, parts });
  const source = (): ReactPartSource & { missingCalls: [string, string][] } => {
    const missingCalls: [string, string][] = [];
    return { url: (lp) => `media://${lp}`, text: async () => '{"v":"5"}', missing: (k, p) => { missingCalls.push([k, p]); }, missingCalls };
  };
  const mountWith = (fake: ReactionRenderer, src: ReactPartSource, rows: ChatViewReact[], props: Partial<ReactionLottieProps> = {}) => {
    const onDone = vi.fn();
    const all: ReactionLottieProps = { reactKey: 'heart', size: 20, clip: null, onDone, ...props };
    const tree = (over: Partial<ReactionLottieProps> = {}) => (
      <ReactionRendererContext.Provider value={fake}>
        <ReactPartSourceContext.Provider value={src}>
          <FrameCatalogue.Provider value={rows}><ReactionLottie {...all} {...over} /></FrameCatalogue.Provider>
        </ReactPartSourceContext.Provider>
      </ReactionRendererContext.Provider>
    );
    const view = render(tree());
    return { ...view, onDone, rerender: (over: Partial<ReactionLottieProps>) => view.rerender(tree(over)) };
  };

  // Element.animate recorded: the burst's animations end when the test says.
  const original = Element.prototype.animate;
  const finishers: (() => void)[] = [];
  const cancels = vi.fn();
  const zooms: Keyframe[][] = [];
  const stubAnimate = () => {
    Element.prototype.animate = function (keyframes: Keyframe[]) {
      zooms.push(keyframes);
      let resolve!: () => void;
      let reject!: (e: unknown) => void;
      const finished = new Promise<Animation>((res, rej) => { resolve = () => res(undefined as never); reject = rej; });
      finished.catch(() => undefined);
      finishers.push(resolve);
      return { finished, cancel: () => { cancels(); reject(new DOMException('cancelled', 'AbortError')); } } as unknown as Animation;
    } as typeof original;
  };
  afterEach(() => { Element.prototype.animate = original; finishers.length = 0; zooms.length = 0; cancels.mockClear(); vi.unstubAllGlobals(); });

  it('a tap with nothing downloaded zooms the still to its center size, asks for the parts, and ends with ended (not failed)', async () => {
    stubAnimate();
    const fake = new FakeRenderer();
    const src = source();
    const { onDone } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip: 'tap', size: 14 });
    expect(fake.plays).toHaveLength(0);
    expect(src.missingCalls).toEqual([['heart', 'around'], ['heart', 'center']]);
    expect(visible(host())).toBe(true);
    expect(host()!.parentElement).toBe(document.body); // a tap's host is on the page body, as for a clip
    expect(host()!.children.length).toBe(1); // one copy of the still, zoomed
    expect(host()!.hasAttribute('data-fallback')).toBe(true); // the e2e counter tells it from the react's own clip
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => { for (const f of finishers) f(); });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('ended');
    expect(visible(host())).toBe(false);
    expect(host()!.hasAttribute('data-fallback')).toBe(false);
    expect(host()!.children).toHaveLength(0);
  });

  it('a long press with nothing downloaded zooms the still past the big play size, to 160 px', async () => {
    stubAnimate();
    const fake = new FakeRenderer();
    const src = source();
    const { onDone } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip: 'big' });
    expect(fake.plays).toHaveLength(0);
    expect(src.missingCalls.map(([, p]) => p)).toEqual(['effect', 'activate', 'center']);
    expect(host()!.children.length).toBe(1);
    expect(zooms[0]![1]!.transform).toBe('scale(8)'); // 20 px icon → 160 px, past the big play's 112 px square
    await act(async () => { for (const f of finishers) f(); });
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('a tap that has center but lacks around plays center and still asks for around', () => {
    stubAnimate();
    const fake = new FakeRenderer();
    const src = source();
    mountWith(fake, src, [row({ idle: `r/${SHA}`, center: `r/${SHA}` })], { clip: 'tap', size: 14 });
    expect(src.missingCalls).toEqual([['heart', 'around']]);
    expect(finishers).toHaveLength(0); // no burst: there is a clip to play
  });

  it('a long press with center but no effect plays center big and asks for effect and activate together', async () => {
    const fake = new FakeRenderer();
    const src = source();
    mountWith(fake, src, [row({ idle: `r/${SHA}`, center: `r/${SHA}` })], { clip: 'big' });
    await act(async () => undefined);
    expect(fake.plays.map((p) => [p.req.file, p.req.size])).toEqual([['center.json', 'big']]);
    expect(src.missingCalls).toEqual([['heart', 'effect'], ['heart', 'activate']]);
  });

  it('a long press with effect but no activate plays effect and asks for activate', () => {
    has('effect.json');
    const fake = new FakeRenderer();
    const src = source();
    mountWith(fake, src, [row({ idle: `r/${SHA}`, effect: 'bundled:heart/effect' })], { clip: 'big' });
    expect(fake.plays.map((p) => p.req.file)).toEqual(['effect.json']);
    expect(src.missingCalls).toEqual([['heart', 'activate']]);
  });

  it('a hover with nothing downloaded and hoverFallback zooms the still a little, no fade, and ends with ended', async () => {
    stubAnimate();
    const fake = new FakeRenderer();
    const src = source();
    const { onDone } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip: 'hover', hoverFallback: true });
    expect(fake.plays).toHaveLength(0);
    expect(src.missingCalls).toEqual([['heart', 'hover']]);
    expect(host()!.children.length).toBe(1);
    expect(zooms[0]![1]!.transform).toBe('scale(1.3)'); // 20 px icon → 26 px
    expect(zooms[0]!.at(-1)!.opacity).toBe(1); // the still takes over at the same size
    await act(async () => { for (const f of finishers) f(); });
    expect(onDone).toHaveBeenCalledWith('ended');
  });

  it('hover (without hoverFallback) and center with nothing downloaded: no burst, the still stays, the part is asked for', () => {
    stubAnimate();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const clip of ['hover', 'center'] as const) {
      const fake = new FakeRenderer();
      const src = source();
      const { onDone, unmount } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip });
      expect(finishers).toHaveLength(0);
      expect(src.missingCalls).toEqual([['heart', clip]]);
      expect(onDone).toHaveBeenCalledWith('failed');
      expect(visible(host())).toBe(false);
      unmount();
    }
  });

  it('under reduced motion a tap with nothing downloaded behaves as before: failed, still stays', () => {
    stubAnimate();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce') }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = new FakeRenderer();
    const { onDone } = mountWith(fake, source(), [row({ idle: `r/${SHA}` })], { clip: 'tap' });
    expect(finishers).toHaveLength(0);
    expect(onDone).toHaveBeenCalledWith('failed');
    expect(visible(host())).toBe(false);
  });

  it('without Element.animate it behaves like reduced motion', () => {
    Element.prototype.animate = undefined as never;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = new FakeRenderer();
    const { onDone } = mountWith(fake, source(), [row({ idle: `r/${SHA}` })], { clip: 'tap' });
    expect(onDone).toHaveBeenCalledWith('failed');
  });

  it('leaving mid-burst cancels it and reports nothing', async () => {
    stubAnimate();
    const { unmount, onDone } = mountWith(new FakeRenderer(), source(), [row({ idle: `r/${SHA}` })], { clip: 'tap' });
    expect(finishers.length).toBe(1);
    unmount();
    expect(cancels).toHaveBeenCalled();
    await act(async () => { for (const f of finishers) f(); });
    expect(onDone).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="reaction-lottie-host"]')).toBeNull();
  });

  it('a clip change cancels the burst and starts the new play', () => {
    stubAnimate();
    const fake = new FakeRenderer();
    const { rerender, onDone } = mountWith(fake, source(), [row({ idle: `r/${SHA}`, hover: 'bundled:heart/hover' })], { clip: 'tap' });
    expect(finishers.length).toBe(1);
    has('hover.json');
    rerender({ clip: 'hover' });
    expect(cancels).toHaveBeenCalled();
    expect(fake.plays.map((p) => p.req.file)).toEqual(['hover.json']);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('every ask is passed on: a part reported missing is wanted again on the next play', () => {
    stubAnimate();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = new FakeRenderer();
    const src = source();
    const { rerender } = mountWith(fake, src, [row({ idle: `r/${SHA}` })], { clip: 'hover' });
    rerender({ clip: null });
    rerender({ clip: 'hover' });
    expect(src.missingCalls).toEqual([['heart', 'hover'], ['heart', 'hover']]);
  });
});


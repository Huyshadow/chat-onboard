import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer';
import { StaticRenderer } from '../../src/renderer/features/chat/adapters/reaction-anim/renderer-factory';
import { ReactionRendererContext } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { ReactionLottie, type ReactionLottieProps } from '../../src/renderer/features/chat/presentation/reactions/components/ReactionLottie';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/features/chat/presentation/reactions/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

const has = (...files: string[]) => { for (const f of files) assets.urls.set(`heart/${f}`, `/assets/heart/${f}`); };

interface FakePlay { req: PlayRequest; stop: ReturnType<typeof vi.fn>; finish(outcome: PlayResult['outcome']): void }

/** Records every play; each one mounts a marker in the host like a real renderer would, and ends when the test says. */
class FakeRenderer implements ReactionRenderer {
  readonly kind = 'css';
  readonly plays: FakePlay[] = [];
  refuse = false;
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
    return { stop, done };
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

  it('host shown while playing, hidden on ended', async () => {
    has('idle.webp', 'center.json');
    const fake = new FakeRenderer();
    const { container, onDone } = mount(fake, { clip: 'center' });
    expect(fake.plays).toHaveLength(1);
    expect(fake.plays[0]!.req).toMatchObject({ reactKey: 'heart', file: 'center.json', src: '/assets/heart/center.json', width: 20, height: 20, size: 'small', loop: false });
    expect(fake.plays[0]!.req.host).toBe(host());
    expect(visible(host())).toBe(true);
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

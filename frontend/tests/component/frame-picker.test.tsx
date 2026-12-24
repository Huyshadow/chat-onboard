import { act as actReact, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewMessage, ChatViewReacts, ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import type { PlayHandle, PlayRequest, PlayResult, ReactionRenderer } from '../../src/renderer/lib/reaction-anim/core/renderer';
import { ReactionRendererContext } from '../../src/renderer/features/chat/presentation/reactions/renderer-context';
import { BrowserThread } from '../../src/renderer/web/thread/BrowserThread';
import { BAR_REACTS, FRAME_REACTS } from '../../src/renderer/features/chat/presentation/reactions/components/FramePicker';
import { createPageReacts } from '../../src/renderer/features/chat/application/reactions/page-reacts';
import { ReactPartSourceContext, createIdlePartSource } from '../../src/renderer/features/chat/presentation/reactions/part-source';
import { PageProbeContext } from '../../src/renderer/features/chat/presentation/shared/page-probe-context';
import type { PageProbe } from '../../src/renderer/features/chat/ports/page-probe';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/lib/reaction-anim/assets/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

afterEach(() => {
  cleanup();
  assets.urls.clear();
  vi.useRealTimers();
});

interface FakePlay { req: PlayRequest; onPill: boolean; stop: ReturnType<typeof vi.fn>; finish(outcome: PlayResult['outcome']): void }

/** Records every play and mounts a marker in its host, like a real renderer; a play ends when the test says. */
class FakeRenderer implements ReactionRenderer {
  readonly kind = 'css';
  readonly plays: FakePlay[] = [];
  play(req: PlayRequest): PlayHandle | null {
    const surface = document.createElement('i');
    req.host.append(surface);
    let resolve!: (r: PlayResult) => void;
    const done = new Promise<PlayResult>((r) => { resolve = r; });
    const finish = (outcome: PlayResult['outcome']) => { surface.remove(); resolve({ outcome, frames: 1, ms: 1 }); };
    const stop = vi.fn(() => finish('stopped'));
    // Where it was drawn, read now: a host leaves the page once its play is over.
    // A tap's play is drawn on the page's body (no scroll height in the thread); only the pill plays the tap clip.
    this.plays.push({ req, onPill: req.host.closest('.chat-react-chip') !== null || req.host.dataset.clip === 'tap', stop, finish });
    return { stop, done };
  }
  readonly warm = vi.fn();
  stats() { return { small: 0, big: 0, refused: 0, failed: 0 }; }
  dispose() {}
}

let renderer: FakeRenderer = new FakeRenderer();

const HEART = FRAME_REACTS[1]!.id;

function message(over: Partial<ChatViewMessage> = {}): ChatViewMessage {
  return { key: 's-1', convId: 2, seq: 1, sender: 'bob', body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null, ...over };
}

const reacts = (rows: ChatViewReacts['rows'], over: Partial<ChatViewReacts> = {}): ChatViewReacts => ({ rows, pending: false, failed: false, ...over });

/** Where a tap on `message()` goes: the page's lane takes the tap (what it does with it is page-reacts.test.ts). */
const TARGET = { convId: 2, seq: 1, clientMsgId: null, mine: false };

/** `live`: the lane's timers run (on the test's fake timers), so a tap is flushed into a batch in flight. */
function renderThread(messages: ChatViewMessage[], catalogue?: ChatViewSnapshot['reacts'], live = false, members?: { userId: string; name: string }[], parts = createIdlePartSource(), probe: PageProbe | null = null) {
  const controlsAct = vi.fn(async () => true);
  const lane = createPageReacts({
    storage: null, transmit: () => undefined, now: () => 0, newId: () => 'r1',
    schedule: live ? (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } : () => () => undefined,
  });
  lane.identity({ user: 'alice', device: 'd1' });
  lane.connection('online');
  const tap = vi.spyOn(lane, 'tap');
  const snapshotOf = (cat?: ChatViewSnapshot['reacts']): ChatViewSnapshot => ({ state: 'online', user: 'alice', server: 's', node: 'n', conversations: [2], messages, ...(cat && { reacts: cat }) });
  renderer = new FakeRenderer();
  const tree = (snapshot: ChatViewSnapshot) => (
    <PageProbeContext.Provider value={probe}>
    <ReactPartSourceContext.Provider value={parts}>
    <ReactionRendererContext.Provider value={renderer}>
      <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, ...(members && { members }), presence: undefined }}
        busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act: controlsAct, send: async () => undefined, sendFile: async () => undefined }}
        onBack={() => undefined} reacts={lane} />
    </ReactionRendererContext.Provider>
    </ReactPartSourceContext.Provider>
    </PageProbeContext.Provider>
  );
  const view = render(tree(snapshotOf(catalogue)));
  // `act` counts the taps the thread hands to the lane. `rerender`: the same thread with a newer stored catalogue.
  return { act: tap, tap, lane, rerender: (cat: ChatViewSnapshot['reacts']) => view.rerender(tree(snapshotOf(cat))) };
}

describe('react picker on a message', () => {
  it('warms the renderer once in idle time, before any open, however many pickers are on screen', async () => {
    renderThread([message(), message({ key: 's-2', seq: 2 })]);
    await vi.waitFor(() => expect(renderer.warm).toHaveBeenCalledTimes(1));
    expect(renderer.plays).toHaveLength(0);
  });

  it('each pick is one tap; the picker stays open for the next', () => {
    const { tap } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const menu = screen.getByRole('menu', { name: 'Pick a reaction' });
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(BAR_REACTS);
    const heart = within(menu).getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
    fireEvent.click(heart);
    fireEvent.click(heart);
    expect(tap).toHaveBeenCalledTimes(2);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'heart', op: 'add' });
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('closes on a press outside it, but not on a press inside', () => {
    renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.pointerDown(within(screen.getByRole('menu')).getAllByRole('menuitem')[0]!);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'React to message' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('opening one message\'s picker closes the picker of another message (Zalo: one bar at a time)', () => {
    renderThread([message(), message({ key: 's-2', seq: 2, body: 'yo' })]);
    const [first, second] = screen.getAllByRole('button', { name: 'React to message' });
    fireEvent.click(first!);
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(first!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(second!);
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(first!.getAttribute('aria-expanded')).toBe('false');
    expect(second!.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes on Escape and gives focus back to the like button', () => {
    renderThread([message()]);
    const trigger = screen.getByRole('button', { name: 'React to message' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('in the panel, "Remove my reactions" is a labelled button, not a bare ✕ that reads as Close', () => {
    renderThread([message({ reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(screen.getByRole('menuitem', { name: 'Remove my reactions' }).textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    expect(screen.getByRole('menuitem', { name: 'Remove my reactions' }).textContent).toBe('Remove my reactions');
  });

  it('the bar shows the first six builtins; the panel lists every one, and a pick there is one tap', () => {
    const { tap } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(screen.getAllByRole('menuitem').map((i) => i.getAttribute('aria-label'))).toEqual(FRAME_REACTS.slice(0, BAR_REACTS).map((r) => r.label));
    expect(screen.queryByRole('menuitem', { name: 'Whale' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    expect(screen.getAllByRole('menuitem').map((i) => i.getAttribute('aria-label'))).toEqual(FRAME_REACTS.map((r) => r.label));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Whale' }));
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'whale', op: 'add' });
  });

  it('offers "Remove my reactions" only when I have some, and sends a clear', () => {
    renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: 'heart', count: 2 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove my reactions' })).toBeNull();
    cleanup();
    const { tap } = renderThread([message({ reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove my reactions' }));
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: null, op: 'clear' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists the stored catalogue once the device keeps one; a key without a glyph is a neutral frame', () => {
    const NUDGE = '00000000-0000-7000-8000-000000000099';
    const builtin = (id: string, key: string, name: string) => ({ id, key, name, ownerId: null, rev: 1, deleted: false, stillMediaId: null });
    const { tap } = renderThread([message()], [builtin(HEART, 'heart', 'Heart'), builtin(NUDGE, 'nudge', 'Nudge')]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const items = within(screen.getByRole('menu', { name: 'Pick a reaction' })).getAllByRole('menuitem');
    expect(items.map((i) => [i.getAttribute('aria-label'), i.textContent])).toEqual([['Heart', '❤️'], ['Nudge', '◻️']]);
    fireEvent.click(items[1]!);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'nudge', op: 'add' });
  });

  it('the like button shows my most tapped react once I have one (Zalo PC)', () => {
    renderThread([message({ reacts: reacts([
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'alice', reactKey: 'haha', count: 3 },
      { userId: 'bob', reactKey: 'heart', count: 5 },
    ]) })]);
    expect(screen.getByRole('button', { name: 'React to message' }).textContent).toBe('😆');
    cleanup();
    renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: 'heart', count: 1 }]) })]);
    const trigger = screen.getByRole('button', { name: 'React to message' });
    expect(trigger.textContent).toBe('');
    expect(trigger.querySelector('svg')).toBeTruthy();
  });

  it('is not offered on the bubble drawn on Send, before the Worker has a row (no client_msg_id yet)', () => {
    renderThread([message({ key: 'l:abc', seq: null, state: 'pending', sender: 'alice' })]);
    expect(screen.queryByRole('button', { name: 'React to message' })).toBeNull();
  });

  it('is offered on my own message that is not ACKed yet; the tap waits for its server_id (F7)', () => {
    const { tap } = renderThread([message({ key: '1700000000001', seq: null, state: 'pending', sender: 'alice' })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label }));
    expect(tap).toHaveBeenCalledWith({ convId: 2, seq: null, clientMsgId: '1700000000001', mine: true }, { reactKey: 'heart', op: 'add' });
  });
});

describe('reacts on the bubble', () => {
  it('shows the most tapped icons and the sum of everyone\'s taps', () => {
    renderThread([message({ reacts: reacts([
      { userId: 'tom', reactKey: 'heart', count: 2 },
      { userId: 'tom', reactKey: 'haha', count: 1 },
      { userId: 'huy', reactKey: 'heart', count: 1 },
    ]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    expect(chip.getAttribute('aria-label')).toBe('Reactions: Heart 3, Haha 1');
    expect(chip.textContent).toBe('❤️😆4');
    expect(screen.getByTestId('react-total').textContent).toBe('4');
  });

  it('marks a tap of mine that is on its way as pending and counts it; the other rows are confirmed', () => {
    const { lane } = renderThread([
      message({ key: 'a', seq: 1, reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1 }]) }),
      message({ key: 'c', seq: 3, reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1000 }]) }),
    ]);
    actReact(() => { lane.tap({ convId: 2, seq: 1, clientMsgId: null, mine: false }, { reactKey: 'heart', op: 'add' }); });
    const chips = screen.getAllByTestId('message-reacts');
    expect(chips.map((c) => c.getAttribute('data-status'))).toEqual(['pending', 'confirmed']);
    expect(screen.getByRole('button', { name: 'Reactions: Heart 2, sending' })).toBeTruthy();
  });

  it('draws nothing when nobody reacted', () => {
    renderThread([message({ reacts: reacts([]) })]);
    expect(screen.queryByTestId('message-reacts')).toBeNull();
  });

  it('never autoplays a received react: the chip is a static glyph', () => {
    renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: 'heart', count: 1 }]) })]);
    expect(screen.getByTestId('message-reacts').querySelector('[data-animated], [data-playing]')).toBeNull();
  });
});

describe('reactions dialog', () => {
  // The chip only shows: a click on it opens the dialog.
  const openDialog = () => fireEvent.click(screen.getByRole('button', { name: /^Reactions:/ }));

  it('has an All tab and one per react; my row ("You") first, then people by taps, each with a line under the name', () => {
    renderThread([message({ reacts: reacts([
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'tom', reactKey: 'heart', count: 2 },
      { userId: 'tom', reactKey: 'haha', count: 1 },
    ]) })]);
    openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(within(dialog).getAllByRole('tab').map((t) => t.textContent)).toEqual(['All 4', '❤️ 3', '😆 1']);
    // Each row: the avatar's initial, the name, the line under it (taps, or how to remove mine), then the reacts.
    const rows = () => within(dialog).getAllByTestId('reaction-row').map((r) => r.textContent);
    expect(rows()).toEqual(['AYouPress ✕ to remove one❤️×1', 'Ttom3 reactions❤️×2😆×1']);
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Haha 1' }));
    expect(rows()).toEqual(['Ttom1 reaction😆×1']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('names people by the chat\'s members: display name, the account when unnamed, and Others for unnamed taps', () => {
    renderThread([message({ reacts: reacts([
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'tom', reactKey: 'heart', count: 3 },
      { userId: 'zed', reactKey: 'haha', count: 2 },
      { userId: '', reactKey: 'wow', count: 1 },
    ]) })], undefined, false, [{ userId: 'alice', name: 'Huy Dang' }, { userId: 'tom', name: 'Tom Tran' }]);
    openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    const names = within(dialog).getAllByTestId('reaction-row').map((r) => r.querySelector('.chat-reactions-name')!.textContent);
    expect(names).toEqual(['You', 'Tom Tran', 'zed', 'Others']);
    // Each avatar, mine too, takes the display name's initial; hovering a name shows the account.
    const [you, tom] = within(dialog).getAllByTestId('reaction-row') as [HTMLElement, HTMLElement];
    expect(you.querySelector('.chat-avatar')!.textContent).toBe('H');
    expect(tom.querySelector('.chat-avatar')!.textContent).toBe('T');
    expect(tom.querySelector('.chat-reactions-name')!.getAttribute('title')).toBe('tom');
  });

  it('is a modal like Zalo PC: Escape or a press on the backdrop closes it and focus goes back to the chip', () => {
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(chip);
    openDialog();
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('each row lists its reacts in the message\'s order, so a tie never reshuffles; the unnamed rest is "Others", last', () => {
    renderThread([message({ reacts: reacts([
      { userId: '', reactKey: 'haha', count: 13 },
      { userId: '', reactKey: 'wow', count: 9 },
      { userId: '', reactKey: 'heart', count: 2 },
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'alice', reactKey: 'haha', count: 1 },
      { userId: 'alice', reactKey: 'wow', count: 1 },
    ]) })]);
    openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(within(dialog).getAllByRole('tab').map((t) => t.getAttribute('aria-label') ?? t.textContent)).toEqual(['All 27', 'Haha 14', 'Wow 10', 'Heart 3']);
    const taps = (row: HTMLElement) => [...row.querySelectorAll('.chat-reactions-taps > [aria-label]')].map((x) => x.getAttribute('aria-label'));
    const [you, others] = within(dialog).getAllByTestId('reaction-row');
    expect(you!.querySelector('.chat-reactions-name')!.textContent).toBe('You');
    expect(taps(you!)).toEqual(['Haha 1', 'Wow 1', 'Heart 1']);
    expect(others!.querySelector('.chat-reactions-name')!.textContent).toBe('Others');
    expect(taps(others!)).toEqual(['Haha 13', 'Wow 9', 'Heart 2']);
  });

  it('each react of mine has its own ✕ that clears that react only; nobody else\'s has one', () => {
    const { tap } = renderThread([message({ reacts: reacts([
      { userId: 'tom', reactKey: 'heart', count: 2 },
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'alice', reactKey: 'haha', count: 1 },
    ]) })]);
    openDialog();
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(within(dialog).getAllByRole('button', { name: /^Remove my / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Remove my Heart', 'Remove my Haha']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove my Haha' }));
    expect(tap).toHaveBeenCalledTimes(1);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'haha', op: 'clear' });
    // The clear shows at once: my Haha is gone, my Heart stays.
    const you = within(screen.getByRole('dialog')).getAllByTestId('reaction-row').find((r) => r.textContent?.includes('You'))!;
    expect([...you.querySelectorAll('.chat-reactions-taps > [aria-label]')].map((x) => x.getAttribute('aria-label'))).toEqual(['Heart 1']);
  });
});

describe('hover preview (plays on this device only, nothing is sent)', () => {
  it('plays the react under the pointer or focus, stops when it leaves, and sends nothing', () => {
    const { act } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const heart = screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
    fireEvent.pointerEnter(heart);
    expect(heart.getAttribute('data-playing')).toBe('true');
    expect(screen.getByRole('menuitem', { name: FRAME_REACTS[0]!.label }).getAttribute('data-playing')).toBeNull();
    fireEvent.pointerLeave(heart);
    expect(heart.getAttribute('data-playing')).toBeNull();
    fireEvent.focus(heart);
    expect(heart.getAttribute('data-playing')).toBe('true');
    fireEvent.blur(heart);
    expect(heart.getAttribute('data-playing')).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });
});

describe('react icons (static idle.webp, glyph fallback)', () => {
  it('missing files return null: the chip and menu still show the glyphs, every icon names its react', async () => {
    const real = await vi.importActual<typeof import('../../src/renderer/lib/reaction-anim/assets/reaction-assets')>(
      '../../src/renderer/lib/reaction-anim/assets/reaction-assets');
    expect(real.reactionAsset('no-such-react', 'idle.webp')).toBeNull();
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }, { userId: 'tom', reactKey: 'haha', count: 1 }]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    expect(chip.textContent).toBe('❤️😆3');
    expect([...chip.querySelectorAll('[data-react-key]')].map((i) => i.getAttribute('data-react-key'))).toEqual(['heart', 'haha']);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const items = within(screen.getByRole('menu', { name: 'Pick a reaction' })).getAllByRole('menuitem');
    const bar = FRAME_REACTS.slice(0, BAR_REACTS);
    expect(items.map((i) => i.textContent)).toEqual(bar.map((r) => r.glyph));
    expect(items.map((i) => i.querySelector('[data-react-key]')?.getAttribute('data-react-key'))).toEqual(bar.map((r) => r.key));
    expect(document.querySelector('img')).toBeNull();
  });

  it('draws idle.webp when the file is there, and the glyph again if the image fails', () => {
    assets.urls.set('heart/idle.webp', '/assets/heart-idle.webp');
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }, { userId: 'tom', reactKey: 'haha', count: 1 }]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    const heart = chip.querySelector('[data-react-key="heart"]')!;
    const img = heart.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('/assets/heart-idle.webp');
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('width')).toBe(img.getAttribute('height'));
    expect(chip.textContent).toBe('😆3');
    fireEvent.error(img);
    expect(heart.querySelector('img')).toBeNull();
    expect(chip.textContent).toBe('❤️😆3');
  });
});

describe('sender plays: hover once, click small, long press big', () => {
  const HEART_KEY = FRAME_REACTS[1]!.key;
  const withFiles = () => {
    for (const f of ['idle.webp', 'hover.json', 'center.json', 'effect.json', 'activate.json']) assets.urls.set(`${HEART_KEY}/${f}`, `/assets/${HEART_KEY}/${f}`);
  };
  /** The picker open on a message whose pill already shows a heart (bob's), so a small play has its icon to land on. */
  function openPicker() {
    withFiles();
    const view = renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: HEART_KEY, count: 1 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    return { ...view, heart: screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label }) };
  }
  const pill = () => screen.getByRole('button', { name: /^Reactions:/ });
  const advance = (ms: number) => actReact(() => { vi.advanceTimersByTime(ms); });
  /** A small play on the pill's heart icon (inside the pill), not in the picker. */
  const smallOnPill = () => renderer.plays.filter((p) => p.req.file === 'center.json' && p.req.size === 'small' && p.onPill);
  const bigPlays = () => renderer.plays.filter((p) => p.req.size === 'big');

  it('each time the bar opens, every choice plays its hover clip once', async () => {
    const { act, heart } = openPicker();
    // Only the heart has files in this test.
    expect(renderer.plays.map((p) => p.req)).toMatchObject([{ reactKey: HEART_KEY, file: 'hover.json', loop: false, size: 'small', width: 32 }]);
    expect(heart.contains(renderer.plays[0]!.req.host)).toBe(true);
    await actReact(async () => { renderer.plays[0]!.finish('ended'); });
    expect(renderer.plays).toHaveLength(1);
    // Closed and opened again: it plays once more.
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(renderer.plays.map((p) => p.req.loop)).toEqual([false, false]);
    expect(act).not.toHaveBeenCalled();
  });

  it('opening the panel prefetches every builtin\'s parts once; the bar alone prefetches nothing', () => {
    const prefetch = vi.fn();
    renderThread([message()], undefined, false, undefined, { ...createIdlePartSource(), prefetch });
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(prefetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    expect(prefetch.mock.calls).toEqual([[FRAME_REACTS.map((r) => r.key)]]);
  });

  it('the panel\'s opening plays leave a missing hover to the prefetch; a hover by the pointer still wants it', async () => {
    const missing = vi.fn();
    renderThread([message()], undefined, false, undefined, { ...createIdlePartSource(), missing, prefetch: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    missing.mockClear();
    await actReact(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(missing.mock.calls.filter(([, part]) => part === 'hover')).toEqual([]);
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: 'Whale' }));
    await vi.waitFor(() => expect(missing).toHaveBeenCalledWith('whale', 'hover'));
  });

  it('a panel tile whose hover clip was not on the device plays it once the clip is saved, while the panel is open', async () => {
    const SHA = 'ab'.repeat(32);
    const whale = FRAME_REACTS.find((r) => r.key === 'whale')!;
    const row = (parts: Record<string, string>) => ({ id: whale.id, key: 'whale', name: 'Whale', ownerId: null, rev: 1, deleted: false, stillMediaId: null, parts });
    const source = { ...createIdlePartSource(), url: (lp: string) => `blob:${lp}`, text: async () => '{"v":"5"}' };
    const view = renderThread([message()], [row({ idle: `r/${SHA}` })], false, undefined, source);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    await actReact(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const whaleHovers = () => renderer.plays.filter((p) => p.req.reactKey === 'whale' && p.req.file === 'hover.json');
    expect(whaleHovers()).toHaveLength(0); // no clip on the device: the still stays
    // The preload (or the panel's prefetch) saves the hover clip: the open panel plays it now.
    view.rerender([row({ idle: `r/${SHA}`, hover: `r/${SHA}` })]);
    await vi.waitFor(() => expect(whaleHovers()).toHaveLength(1));
    expect(whaleHovers()[0]!.req.loop).toBe(false);
    // Once: a later catalogue update plays nothing more.
    await actReact(async () => { whaleHovers()[0]!.finish('ended'); });
    view.rerender([row({ idle: `r/${SHA}`, hover: `r/${SHA}` })]);
    await actReact(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(whaleHovers()).toHaveLength(1);
  });

  it('opening the panel plays every react\'s hover clip once, the panel-only ones too', async () => {
    openPicker();
    assets.urls.set('whale/hover.json', '/assets/whale/hover.json');
    await actReact(async () => { renderer.plays[0]!.finish('ended'); });
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    // A few start per frame (INTRO_PER_FRAME), in the pop-in's order, so they arrive over the next frames.
    const hovers = () => renderer.plays.filter((p) => p.req.file === 'hover.json').slice(1);
    await vi.waitFor(() => expect(hovers()).toHaveLength(2));
    expect(hovers().map((p) => [p.req.reactKey, p.req.loop]).sort()).toEqual([[HEART_KEY, false], ['whale', false]].sort());
  });

  it('the panel\'s open-time plays start a few per frame, not all in the click', () => {
    for (const r of FRAME_REACTS) assets.urls.set(`${r.key}/hover.json`, `/assets/${r.key}/hover.json`);
    renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(renderer.plays).toHaveLength(3);
    const before = renderer.plays.length;
    fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
    expect(renderer.plays.length - before).toBe(3);
  });

  it('hover plays the hover clip once (I2): the opening play is not doubled, and a later hover plays it once, never looped', async () => {
    const { act, heart } = openPicker();
    expect(renderer.plays).toHaveLength(1);
    // The opening play is still running: the pointer on the choice does not start a second one.
    fireEvent.pointerEnter(heart);
    expect(renderer.plays).toHaveLength(1);
    expect(renderer.plays[0]!.req.loop).toBe(false);
    await actReact(async () => { renderer.plays[0]!.finish('ended'); });
    // Left and entered again once it is over: one more play, one shot.
    fireEvent.pointerLeave(heart);
    fireEvent.pointerEnter(heart);
    expect(renderer.plays).toHaveLength(2);
    expect(renderer.plays[1]!.req).toMatchObject({ reactKey: HEART_KEY, file: 'hover.json', loop: false, size: 'small', width: 32 });
    await actReact(async () => { renderer.plays[1]!.finish('ended'); });
    expect(renderer.plays).toHaveLength(2);
    // Focus is a hover too.
    fireEvent.pointerLeave(heart);
    fireEvent.blur(heart);
    fireEvent.focus(heart);
    expect(renderer.plays).toHaveLength(3);
    expect(renderer.plays[2]!.req.loop).toBe(false);
    fireEvent.blur(heart);
    expect(renderer.plays[2]!.stop).toHaveBeenCalledTimes(1);
    expect(act).not.toHaveBeenCalled();
  });

  it('click → 1 tap + small flash', () => {
    vi.useFakeTimers();
    const { act, tap, heart } = openPicker();
    fireEvent.pointerDown(heart);
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(1);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'heart', op: 'add' });
    expect(smallOnPill()).toHaveLength(1);
    expect(smallOnPill()[0]!.req).toMatchObject({ reactKey: HEART_KEY, loop: false });
    expect(pill().querySelector(`[data-react-key="${HEART_KEY}"]`)).toBeTruthy();
    expect(bigPlays()).toHaveLength(0);
    // Nothing more later: the timer of the press was cleared.
    advance(2000);
    expect(act).toHaveBeenCalledTimes(1);
    expect(bigPlays()).toHaveLength(0);
  });

  it('a second click while the small flash plays starts it again', () => {
    const { act, heart } = openPicker();
    fireEvent.click(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(2);
    expect(smallOnPill()).toHaveLength(2);
    expect(smallOnPill()[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it('a press held 150 ms asks for a long press\'s effect and activate when the device lacks them; a quick tap and a react that has them ask nothing', () => {
    vi.useFakeTimers();
    const SHA = 'cd'.repeat(32);
    const whale = FRAME_REACTS.find((r) => r.key === 'whale')!;
    const row = (parts: Record<string, string>) => ({ id: whale.id, key: 'whale', name: 'Whale', ownerId: null, rev: 1, deleted: false, stillMediaId: null, parts });
    const want = vi.fn();
    const source = { ...createIdlePartSource(), url: (lp: string) => `blob:${lp}`, want };
    const view = renderThread([message()], [row({ idle: `r/${SHA}` })], false, undefined, source);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const whaleItem = () => screen.getByRole('menuitem', { name: 'Whale' });
    // A quick tap (released before 150 ms): nothing is asked.
    fireEvent.pointerDown(whaleItem());
    advance(149);
    fireEvent.pointerUp(whaleItem());
    advance(500);
    expect(want).not.toHaveBeenCalled();
    // Held 150 ms: it may become a long press, its two parts are asked for at once.
    fireEvent.pointerDown(whaleItem());
    advance(150);
    expect(want.mock.calls).toEqual([['whale', 'effect'], ['whale', 'activate']]);
    fireEvent.pointerUp(whaleItem());
    want.mockClear();
    view.rerender([row({ idle: `r/${SHA}`, effect: `r/${SHA}`, activate: `r/${SHA}` })]);
    fireEvent.pointerDown(whaleItem());
    advance(150);
    expect(want).not.toHaveBeenCalled();
  });

  it('a long press reports react.long_press with whether the effect was on the device when it fired', () => {
    vi.useFakeTimers();
    const SHA = 'cd'.repeat(32);
    const whale = FRAME_REACTS.find((r) => r.key === 'whale')!;
    const row = (parts: Record<string, string>) => ({ id: whale.id, key: 'whale', name: 'Whale', ownerId: null, rev: 1, deleted: false, stillMediaId: null, parts });
    const seen: { event: string; [k: string]: unknown }[] = [];
    const observer = { emit: (event: string, fields: Record<string, unknown>) => seen.push({ event, ...fields }) };
    const probe = { observer: () => observer } as unknown as PageProbe;
    const source = { ...createIdlePartSource(), url: (lp: string) => `blob:${lp}`, want: vi.fn() };
    const view = renderThread([message()], [row({ idle: `r/${SHA}` })], false, undefined, source, probe);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: 'Whale' }));
    // The effect is saved during the hold: it counts as ready when the long press fires.
    view.rerender([row({ idle: `r/${SHA}`, effect: `r/${SHA}`, activate: `r/${SHA}` })]);
    advance(400);
    expect(seen.filter((e) => e.event === 'react.long_press')).toEqual([{ event: 'react.long_press', react_key: 'whale', effect_ready: true }]);
  });

  it('hold 400 ms → the choice grows, then 1 tap at 400 ms and the big flash; the bar plays out, then closes', () => {
    vi.useFakeTimers();
    const { act, tap, heart } = openPicker();
    vi.spyOn(pill(), 'getBoundingClientRect').mockReturnValue({ left: 100, top: 200, width: 40, height: 20, right: 140, bottom: 220, x: 100, y: 200, toJSON: () => ({}) });
    fireEvent.pointerDown(heart);
    expect(heart.hasAttribute('data-holding')).toBe(true);
    advance(399);
    expect(act).not.toHaveBeenCalled();
    expect(bigPlays()).toHaveLength(0);
    expect(screen.getByRole('menu')).toBeTruthy();
    advance(1);
    // The pressed choice keeps growing while the rest of the bar fades; it closes after the play-out.
    expect(screen.getByRole('menu').hasAttribute('data-closing')).toBe(true);
    expect(heart.hasAttribute('data-launch')).toBe(true);
    advance(219);
    expect(screen.getByRole('menu')).toBeTruthy();
    advance(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'React to message' }));
    expect(act).toHaveBeenCalledTimes(1);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'heart', op: 'add', effect: 'big' });
    expect(bigPlays().map((p) => p.req.file)).toEqual(['effect.json', 'activate.json']);
    expect(smallOnPill()).toHaveLength(0);
    // Centred on the pill, on the page's body (the thread's scroll box would clip it).
    const burst = screen.getByTestId('reaction-burst');
    expect(burst.parentElement).toBe(document.body);
    expect(burst.contains(bigPlays()[0]!.req.host)).toBe(true);
    expect(burst.style.left).toBe('120px');
    expect(burst.style.top).toBe('210px');
    // The release lands on no choice: still 1 tap. Opened again, a click is a tap.
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(1);
    expect(smallOnPill()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const again = screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
    expect(again.hasAttribute('data-holding')).toBe(false);
    fireEvent.pointerDown(again);
    fireEvent.pointerUp(again);
    fireEvent.click(again);
    expect(act).toHaveBeenCalledTimes(2);
    expect(smallOnPill()).toHaveLength(1);
  });

  it('opened again during the play-out: a fresh bar, nothing left closing', () => {
    vi.useFakeTimers();
    const { heart } = openPicker();
    fireEvent.pointerDown(heart);
    advance(400);
    const like = screen.getByRole('button', { name: 'React to message' });
    fireEvent.click(like);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(like);
    advance(400);
    expect(screen.getByRole('menu').hasAttribute('data-closing')).toBe(false);
    expect(screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label }).hasAttribute('data-launch')).toBe(false);
  });

  it('the big flash leaves the page when it ends', async () => {
    vi.useFakeTimers();
    const { heart } = openPicker();
    fireEvent.pointerDown(heart);
    advance(400);
    expect(screen.getByTestId('reaction-burst')).toBeTruthy();
    await actReact(async () => { for (const p of bigPlays()) p.finish('ended'); });
    expect(screen.queryByTestId('reaction-burst')).toBeNull();
  });

  it('hold 399 ms then release → 1 tap small', () => {
    vi.useFakeTimers();
    const { act, heart } = openPicker();
    fireEvent.pointerDown(heart);
    advance(399);
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    advance(2000);
    expect(act).toHaveBeenCalledTimes(1);
    expect(smallOnPill()).toHaveLength(1);
    expect(bigPlays()).toHaveLength(0);
  });

  it('leave before 400 ms → 0 taps', () => {
    vi.useFakeTimers();
    const { act, heart } = openPicker();
    fireEvent.pointerDown(heart);
    advance(200);
    fireEvent.pointerLeave(heart);
    expect(heart.hasAttribute('data-holding')).toBe(false);
    advance(2000);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(heart);
    advance(100);
    fireEvent.pointerCancel(heart);
    advance(2000);
    expect(act).not.toHaveBeenCalled();
    expect(smallOnPill()).toHaveLength(0);
    expect(bigPlays()).toHaveLength(0);
  });

  it('holding 2 s → still 1 tap', () => {
    vi.useFakeTimers();
    const { act, heart } = openPicker();
    fireEvent.pointerDown(heart);
    advance(2000);
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(1);
    expect(bigPlays().map((p) => p.req.file)).toEqual(['effect.json', 'activate.json']);
  });

  it('Enter → 1 tap small', () => {
    vi.useFakeTimers();
    const { act, heart } = openPicker();
    heart.focus();
    fireEvent.keyDown(heart, { key: 'Enter' });
    // A browser turns Enter/Space on a button into a click with detail 0; there is no press, so no long press.
    fireEvent.click(heart, { detail: 0 });
    fireEvent.keyUp(heart, { key: 'Enter' });
    advance(2000);
    expect(act).toHaveBeenCalledTimes(1);
    expect(smallOnPill()).toHaveLength(1);
    expect(bigPlays()).toHaveLength(0);
  });
});

// v1/4 Task 7: the picker's edges A0-A3 on the bubble, and the "sending…" marker of a kept tap (A8).
describe('v1/4 picker edges A0-A3 and sending… (A8)', () => {
  const HEART_KEY = FRAME_REACTS[1]!.key;
  const withFiles = () => {
    for (const f of ['idle.webp', 'hover.json', 'center.json', 'effect.json', 'activate.json']) assets.urls.set(`${HEART_KEY}/${f}`, `/assets/${HEART_KEY}/${f}`);
  };
  const bubble = () => screen.getByTestId('chat-message').querySelector('.chat-bubble') as HTMLElement;
  const advance = (ms: number) => actReact(() => { vi.advanceTimersByTime(ms); });
  const heartChoice = () => screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
  const hoverPlays = () => renderer.plays.filter((p) => p.req.file === 'hover.json' && p.req.size === 'small');
  const bigPlays = () => renderer.plays.filter((p) => p.req.size === 'big');
  const smallOnPill = () => renderer.plays.filter((p) => p.req.file === 'center.json' && p.req.size === 'small' && p.onPill);

  it('A0 → A1 hover opens picker with small anim, nothing sent', () => {
    withFiles();
    const { act } = renderThread([message()]);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.pointerEnter(bubble(), { pointerType: 'mouse' });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(hoverPlays()).toHaveLength(1);
    expect(bigPlays()).toHaveLength(0);
    expect(act).not.toHaveBeenCalled();
  });

  it('A0 → A1 right-click', () => {
    withFiles();
    const { act } = renderThread([message()]);
    const notPrevented = fireEvent.contextMenu(bubble());
    expect(notPrevented).toBe(false);
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(hoverPlays()).toHaveLength(1);
    expect(act).not.toHaveBeenCalled();
  });

  it('A0 → A1 dbl-click', () => {
    withFiles();
    const { act } = renderThread([message()]);
    fireEvent.doubleClick(bubble());
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(hoverPlays()).toHaveLength(1);
    expect(act).not.toHaveBeenCalled();
  });

  it('a touch pointer entering the bubble does not open it', () => {
    renderThread([message()]);
    fireEvent.pointerEnter(bubble(), { pointerType: 'touch' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('A1 → A0 Esc', () => {
    const { act } = renderThread([message()]);
    fireEvent.doubleClick(bubble());
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });

  it('A1 → A0 click outside', () => {
    const { act } = renderThread([message()]);
    fireEvent.doubleClick(bubble());
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });

  it('A1 → A2+A3 click: small anim', () => {
    vi.useFakeTimers();
    withFiles();
    const { act, tap } = renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: HEART_KEY, count: 1 }]) })]);
    fireEvent.doubleClick(bubble());
    const heart = heartChoice();
    fireEvent.pointerDown(heart);
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(1);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'heart', op: 'add' });
    expect(smallOnPill()).toHaveLength(1);
    expect(bigPlays()).toHaveLength(0);
  });

  it('A1 → A2+A3 long press 400 ms: big anim', () => {
    vi.useFakeTimers();
    withFiles();
    const { act, tap } = renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: HEART_KEY, count: 1 }]) })]);
    fireEvent.doubleClick(bubble());
    const heart = heartChoice();
    fireEvent.pointerDown(heart);
    advance(399);
    expect(act).not.toHaveBeenCalled();
    expect(bigPlays()).toHaveLength(0);
    advance(1);
    expect(act).toHaveBeenCalledTimes(1);
    expect(tap).toHaveBeenCalledWith(TARGET, { reactKey: 'heart', op: 'add', effect: 'big' });
    expect(bigPlays().length).toBeGreaterThan(0);
    expect(smallOnPill()).toHaveLength(0);
  });

  it('A3 not undone on REJECTED: the +1 goes, the play that was started keeps going', async () => {
    vi.useFakeTimers();
    withFiles();
    const { lane, tap } = renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: HEART_KEY, count: 1 }]) })], undefined, true);
    // The lane's start (its pull) is a few microtasks; the tap goes out in a batch after the 500 ms flush.
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.doubleClick(bubble());
    const heart = heartChoice();
    fireEvent.pointerDown(heart);
    fireEvent.pointerUp(heart);
    fireEvent.click(heart);
    expect(tap).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('react-total').textContent).toBe('2');
    const play = smallOnPill()[0]!;
    await vi.advanceTimersByTimeAsync(500);
    await actReact(async () => {
      lane.event({ type: 'ack', ack: { conv: 2, ids: ['r1'], status: 'OK', seqs: [], rejected: [{ client_react_id: 'r1', code: 'unknown_message' }] } });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('react-total').textContent).toBe('1');
    expect(play.stop).not.toHaveBeenCalled();
    expect(smallOnPill()).toHaveLength(1);
  });

  it('A8 shows sending… and no +1', () => {
    const storage = new Map<string, string>();
    storage.set('pending_reacts:alice:d1', JSON.stringify([{ clientReactId: 'k1', conv: 2, serverId: 1, emoji: 'heart', op: 'add', at: 0, seq: 1 }]));
    const lane = createPageReacts({
      storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v), removeItem: (k) => void storage.delete(k) },
      transmit: () => undefined, schedule: () => () => undefined, now: () => 0, newId: () => 'r1',
    });
    lane.identity({ user: 'alice', device: 'd1' });
    lane.connection('syncing');
    const snapshot: ChatViewSnapshot = { state: 'online', user: 'alice', server: 's', node: 'n', conversations: [2], messages: [message({ reacts: reacts([{ userId: 'bob', reactKey: HEART_KEY, count: 1 }]) })] };
    render(
      <ReactionRendererContext.Provider value={new FakeRenderer()}>
        <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
          busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act: async () => true, send: async () => undefined, sendFile: async () => undefined }}
          onBack={() => undefined} reacts={lane} />
      </ReactionRendererContext.Provider>,
    );
    expect(screen.queryByText(/sending/)).toBeNull();
    expect(screen.getByTestId('react-total').textContent).toBe('1');
    expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('sending');
  });
});

// The input machine of the diagram (I0-I7): hovering only shows things, a press is a tap or a long press, and anything that takes the
// pointer away before 400 ms cancels it. Taps go through the round react button and its bar; the pill only shows and opens the dialog.
describe('input machine I0-I7', () => {
  const HEART_KEY = FRAME_REACTS[1]!.key;
  const withFiles = () => {
    for (const f of ['idle.webp', 'hover.json', 'center.json', 'effect.json', 'activate.json']) assets.urls.set(`${HEART_KEY}/${f}`, `/assets/${HEART_KEY}/${f}`);
  };
  const bubble = () => screen.getByTestId('chat-message').querySelector('.chat-bubble') as HTMLElement;
  const advance = (ms: number) => actReact(() => { vi.advanceTimersByTime(ms); });
  const chip = () => screen.getByRole('button', { name: /^Reactions:/ });
  const wrap = () => screen.getByTestId('message-reacts');
  const heartAndHaha = () => reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }, { userId: 'tom', reactKey: 'haha', count: 1 }, { userId: 'huy', reactKey: 'heart', count: 1 }]);
  const bigPlays = () => renderer.plays.filter((p) => p.req.size === 'big');
  const smallOnPill = () => renderer.plays.filter((p) => p.req.file === 'center.json' && p.req.size === 'small' && p.onPill);

  it('hover shows the reaction bar and never sends', () => {
    vi.useFakeTimers();
    const { act } = renderThread([message({ reacts: heartAndHaha() })], undefined, true);
    fireEvent.pointerEnter(bubble(), { pointerType: 'mouse' });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerEnter(screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label }));
    fireEvent.pointerEnter(chip());
    advance(5_000);
    expect(act).not.toHaveBeenCalled();
  });

  it('hover on an emoji plays its preview once', () => {
    withFiles();
    renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const heart = screen.getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
    fireEvent.pointerEnter(heart);
    const hover = renderer.plays.filter((p) => p.req.file === 'hover.json');
    // The opening play was taken over by the pointer's: one play, and it does not loop.
    expect(hover.at(-1)!.req.loop).toBe(false);
    actReact(() => { hover.at(-1)!.finish('ended'); });
    expect(renderer.plays.filter((p) => p.req.file === 'hover.json')).toHaveLength(hover.length);
  });

  it('the chip caps its sum at 99+ and shows no who list on hover; its name keeps the real numbers', () => {
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 150 }, { userId: 'tom', reactKey: 'haha', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 2 }]) })]);
    fireEvent.pointerEnter(wrap(), { pointerType: 'mouse' });
    fireEvent.pointerEnter(chip(), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByTestId('react-total').textContent).toBe('99+');
    expect(chip().getAttribute('aria-label')).toBe('Reactions: Heart 152, Haha 1');
  });

  it('a press, a click or a 400 ms hold on the chip or one of its icons sends nothing: a click opens the dialog', () => {
    withFiles();
    vi.useFakeTimers();
    const { act } = renderThread([message({ reacts: heartAndHaha() })]);
    const haha = chip().querySelector('[data-react-key="haha"]')!;
    fireEvent.pointerDown(haha);
    advance(2_000);
    fireEvent.pointerUp(haha);
    fireEvent.click(haha);
    expect(act).not.toHaveBeenCalled();
    expect(bigPlays()).toHaveLength(0);
    expect(smallOnPill()).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: 'Reactions' })).toBeTruthy();
  });

});

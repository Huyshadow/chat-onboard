import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewMessage, ChatViewReacts, ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import { BrowserThread } from '../../src/renderer/web/BrowserThread';
import { FRAME_REACTS } from '../../src/renderer/features/chat/presentation/components/FramePicker';

// The asset folder is gitignored and filled only on a dev machine: tests choose which files exist.
const assets = vi.hoisted(() => ({ urls: new Map<string, string>() }));
vi.mock('../../src/renderer/features/chat/presentation/reactions/reaction-assets', () => ({
  reactionAsset: (key: string, file: string) => assets.urls.get(`${key}/${file}`) ?? null,
}));

afterEach(() => {
  cleanup();
  assets.urls.clear();
});

const HEART = FRAME_REACTS[1]!.id;

function message(over: Partial<ChatViewMessage> = {}): ChatViewMessage {
  return { key: 's-1', convId: 2, seq: 1, sender: 'bob', body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null, ...over };
}

const reacts = (rows: ChatViewReacts['rows'], over: Partial<ChatViewReacts> = {}): ChatViewReacts => ({ rows, pending: false, failed: false, ...over });

function renderThread(messages: ChatViewMessage[], catalogue?: ChatViewSnapshot['reacts']) {
  const act = vi.fn(async () => true);
  const snapshot: ChatViewSnapshot = { state: 'online', user: 'alice', server: 's', node: 'n', conversations: [2], messages, ...(catalogue && { reacts: catalogue }) };
  render(
    <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
      busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act, send: async () => undefined, sendFile: async () => undefined }}
      onBack={() => undefined} />,
  );
  return { act };
}

describe('react picker on a message', () => {
  it('each pick is one tap; the picker stays open for the next', () => {
    const { act } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const menu = screen.getByRole('menu', { name: 'Pick a reaction' });
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(FRAME_REACTS.length);
    const heart = within(menu).getByRole('menuitem', { name: FRAME_REACTS[1]!.label });
    fireEvent.click(heart);
    fireEvent.click(heart);
    expect(act).toHaveBeenCalledTimes(2);
    expect(act).toHaveBeenCalledWith({ type: 'react', convId: 2, seq: 1, reactId: HEART });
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

  it('closes on Escape and gives focus back to the like button', () => {
    renderThread([message()]);
    const trigger = screen.getByRole('button', { name: 'React to message' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('offers "Remove my reactions" only when I have some, and sends a clear', () => {
    renderThread([message({ reacts: reacts([{ userId: 'bob', reactKey: 'heart', count: 2 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove my reactions' })).toBeNull();
    cleanup();
    const { act } = renderThread([message({ reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1 }]) })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove my reactions' }));
    expect(act).toHaveBeenCalledWith({ type: 'clearReacts', convId: 2, seq: 1 });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists the stored catalogue once the device keeps one; a key without a glyph is a neutral frame', () => {
    const CLAP = '00000000-0000-7000-8000-000000000009';
    const { act } = renderThread([message()], [{ id: HEART, key: 'heart' }, { id: CLAP, key: 'clap' }]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const items = within(screen.getByRole('menu', { name: 'Pick a reaction' })).getAllByRole('menuitem');
    expect(items.map((i) => [i.getAttribute('aria-label'), i.textContent])).toEqual([['Heart', '❤️'], ['Clap', '◻️']]);
    fireEvent.click(items[1]!);
    expect(act).toHaveBeenCalledWith({ type: 'react', convId: 2, seq: 1, reactId: CLAP });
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

  it('is not offered on a message that is not sent yet', () => {
    renderThread([message({ key: 'c-1', seq: null, state: 'pending', sender: 'alice' })]);
    expect(screen.queryByRole('button', { name: 'React to message' })).toBeNull();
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

  it('marks pending and failed states', () => {
    renderThread([
      message({ key: 'a', seq: 1, reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1 }], { pending: true }) }),
      message({ key: 'b', seq: 2, reacts: reacts([], { failed: true }) }),
      message({ key: 'c', seq: 3, reacts: reacts([{ userId: 'alice', reactKey: 'heart', count: 1000 }]) }),
    ]);
    const chips = screen.getAllByTestId('message-reacts');
    expect(chips.map((c) => c.getAttribute('data-status'))).toEqual(['pending', 'failed', 'confirmed']);
    expect(screen.getByRole('button', { name: 'Reactions: Heart 1, sending' })).toBeTruthy();
    expect(screen.getByText(/not saved/i)).toBeTruthy();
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
  it('has an All tab and one per react, rows of names and taps, most first; I am "You"', () => {
    renderThread([message({ reacts: reacts([
      { userId: 'alice', reactKey: 'heart', count: 1 },
      { userId: 'tom', reactKey: 'heart', count: 2 },
      { userId: 'tom', reactKey: 'haha', count: 1 },
    ]) })]);
    fireEvent.click(screen.getByRole('button', { name: /^Reactions:/ }));
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(within(dialog).getAllByRole('tab').map((t) => t.textContent)).toEqual(['All 4', '❤️ 3', '😆 1']);
    // Each row: the avatar's initial, the name, then the taps.
    const rows = () => within(dialog).getAllByTestId('reaction-row').map((r) => r.textContent);
    expect(rows()).toEqual(['Ttom❤️2😆1', 'AYou❤️1']);
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Haha 1' }));
    expect(rows()).toEqual(['Ttom😆1']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is a modal like Zalo PC: Escape or a press on the backdrop closes it and focus goes back to the chip', () => {
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    fireEvent.click(chip);
    const dialog = screen.getByRole('dialog', { name: 'Reactions' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(chip);
    fireEvent.click(chip);
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
    expect(screen.queryByRole('dialog')).toBeNull();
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
    const real = await vi.importActual<typeof import('../../src/renderer/features/chat/presentation/reactions/reaction-assets')>(
      '../../src/renderer/features/chat/presentation/reactions/reaction-assets');
    expect(real.reactionAsset('no-such-react', 'idle.webp')).toBeNull();
    renderThread([message({ reacts: reacts([{ userId: 'tom', reactKey: 'heart', count: 2 }, { userId: 'tom', reactKey: 'haha', count: 1 }]) })]);
    const chip = screen.getByRole('button', { name: /^Reactions:/ });
    expect(chip.textContent).toBe('❤️😆3');
    expect([...chip.querySelectorAll('[data-react-key]')].map((i) => i.getAttribute('data-react-key'))).toEqual(['heart', 'haha']);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const items = within(screen.getByRole('menu', { name: 'Pick a reaction' })).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(FRAME_REACTS.map((r) => r.glyph));
    expect(items.map((i) => i.querySelector('[data-react-key]')?.getAttribute('data-react-key'))).toEqual(FRAME_REACTS.map((r) => r.key));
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

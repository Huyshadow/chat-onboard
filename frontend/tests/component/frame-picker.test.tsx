import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import { BrowserThread } from '../../src/renderer/web/BrowserThread';
import { FRAME_REACTS } from '../../src/renderer/features/chat/presentation/components/FramePicker';

afterEach(cleanup);

const LIKE = FRAME_REACTS[0]!.id;
const HEART = FRAME_REACTS[1]!.id;

function message(over: Partial<ChatViewMessage> = {}): ChatViewMessage {
  return { key: 's-1', convId: 2, seq: 1, sender: 'bob', body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null, ...over };
}

function renderThread(messages: ChatViewMessage[], reacts?: ChatViewSnapshot['reacts']) {
  const act = vi.fn(async () => true);
  const snapshot: ChatViewSnapshot = { state: 'online', user: 'alice', server: 's', node: 'n', conversations: [2], messages, ...(reacts && { reacts }) };
  render(
    <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
      busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act, send: async () => undefined, sendFile: async () => undefined }}
      onBack={() => undefined} />,
  );
  return { act };
}

describe('frame picker on a message', () => {
  it('opens on a sent message and sends the picked frame', () => {
    const { act } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const menu = screen.getByRole('menu', { name: 'Pick a frame' });
    expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(FRAME_REACTS.length);
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: FRAME_REACTS[1]!.label }));
    expect(act).toHaveBeenCalledWith({ type: 'frame', convId: 2, seq: 1, frameId: HEART });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('lists the stored catalogue once the device keeps one; a key without a glyph is a neutral frame', () => {
    const CLAP = '00000000-0000-7000-8000-000000000009';
    const { act } = renderThread([message({ frame: { id: CLAP, status: 'confirmed' } })], [{ id: HEART, key: 'heart' }, { id: CLAP, key: 'clap' }]);
    expect(screen.getByTestId('message-frame').getAttribute('aria-label')).toBe('Clap frame');
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const items = within(screen.getByRole('menu', { name: 'Pick a frame' })).getAllByRole('menuitemradio');
    expect(items.map((i) => [i.getAttribute('aria-label'), i.textContent])).toEqual([['Heart', '❤️'], ['Clap', '◻️']]);
    fireEvent.click(items[0]!);
    expect(act).toHaveBeenCalledWith({ type: 'frame', convId: 2, seq: 1, frameId: HEART });
  });

  it('is not offered on a message that is not sent yet', () => {
    renderThread([message({ key: 'c-1', seq: null, state: 'pending', sender: 'alice' })]);
    expect(screen.queryByRole('button', { name: 'React to message' })).toBeNull();
  });

  it('shows the frame with its state: pending, confirmed, failed with why', () => {
    renderThread([
      message({ key: 'a', seq: 1, frame: { id: LIKE, status: 'pending' } }),
      message({ key: 'b', seq: 2, frame: { id: HEART, status: 'confirmed' } }),
      message({ key: 'c', seq: 3, frame: { id: LIKE, status: 'failed' } }),
    ]);
    const chips = screen.getAllByTestId('message-frame');
    expect(chips.map((c) => c.getAttribute('data-status'))).toEqual(['pending', 'confirmed', 'failed']);
    expect(chips[0]!.getAttribute('aria-label')).toBe(`${FRAME_REACTS[0]!.label} frame, sending`);
    expect(screen.getByText(/only the person who set it can change it/i)).toBeTruthy();
  });

  it('removes the frame when the current one is picked again', () => {
    const { act } = renderThread([message({ frame: { id: LIKE, status: 'confirmed' } })]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const current = screen.getByRole('menuitemradio', { name: FRAME_REACTS[0]!.label });
    expect(current.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(current);
    expect(act).toHaveBeenCalledWith({ type: 'frame', convId: 2, seq: 1, frameId: null });
  });

  it('renders the static image of a frame and never autoplays it (receivers see it still)', () => {
    renderThread([message({ frame: { id: HEART, status: 'confirmed' } })]);
    const chip = screen.getByTestId('message-frame');
    expect(chip.querySelector('[data-animated]')).toBeNull();
    expect(chip.textContent).toContain(FRAME_REACTS[1]!.glyph);
  });

  it('shows an unknown frame id as a neutral static image', () => {
    renderThread([message({ frame: { id: 'not-in-catalogue', status: 'confirmed' } })]);
    expect(screen.getByTestId('message-frame').getAttribute('aria-label')).toBe('Frame');
  });
});

describe('hover preview (proposal: plays on this device only, nothing is sent)', () => {
  it('plays the frame under the pointer or focus, stops when it leaves, and sends nothing', () => {
    const { act } = renderThread([message()]);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    const heart = screen.getByRole('menuitemradio', { name: FRAME_REACTS[1]!.label });
    fireEvent.pointerEnter(heart);
    expect(heart.getAttribute('data-playing')).toBe('true');
    expect(screen.getByRole('menuitemradio', { name: FRAME_REACTS[0]!.label }).getAttribute('data-playing')).toBeNull();
    fireEvent.pointerLeave(heart);
    expect(heart.getAttribute('data-playing')).toBeNull();
    fireEvent.focus(heart);
    expect(heart.getAttribute('data-playing')).toBe('true');
    fireEvent.blur(heart);
    expect(heart.getAttribute('data-playing')).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });
});

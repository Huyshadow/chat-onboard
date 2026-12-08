import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeDesktop } from '../helpers/fake-desktop';
import { api, bodies, openConversation, page, range, rows, signedIn, desktopAccess } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/shell/ChatPanel';

beforeEach(() => {
  fakeDesktop.reset();
});

afterEach(cleanup);

const loadOlder = () => screen.queryByRole('button', { name: 'Load older messages' });
const seqs = (from: number, to: number) => range(from, to).map((m) => m.body);

describe('conversation history ranges', () => {
  it('a catch-up larger than a page while the conversation is open does not leave a hole (C2)', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page(range(1, 20), false));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(loadOlder()).toBeNull();
    api.chat.messages.mockResolvedValue(page(range(200, 249), true));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(bodies()).toEqual(seqs(200, 249)));
    expect(loadOlder()).toBeTruthy();
  });

  it('an empty first page does not hide Load older once a later page says more exist (C4)', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([], false));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(loadOlder()).toBeNull();
    api.chat.messages.mockResolvedValue(page(range(151, 200), true));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(bodies()).toEqual(seqs(151, 200)));
    expect(loadOlder()).toBeTruthy();
  });

  it('once every older page is loaded, a new message does not bring Load older back (C4)', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page(range(51, 100), true));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    api.chat.messages.mockResolvedValue(page(range(1, 50), false));
    act(() => loadOlder()!.click());
    await waitFor(() => expect(loadOlder()).toBeNull());
    api.chat.messages.mockResolvedValue(page(range(52, 101), true));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(bodies()).toEqual(seqs(1, 101)));
    expect(loadOlder()).toBeNull();
  });
});

describe('row identity', () => {
  it('a sent message keeps its row (same DOM node) from pending to sent (P11)', async () => {
    signedIn();
    const mine = { clientMsgId: 'c1', sender: 'bob', mine: true, body: 'hello' };
    api.chat.messages.mockResolvedValue(page([...range(1, 2), { ...range(0, 0)[0]!, ...mine, seq: null, state: 'pending' as const }]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const before = rows()[2]!;
    expect(before.dataset.state).toBe('pending');
    api.chat.messages.mockResolvedValue(page([...range(1, 2), { ...range(3, 3)[0]!, ...mine }]));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(rows()[2]!.dataset.state).toBe('sent'));
    expect(rows()[2]).toBe(before);
    expect(before.isConnected).toBe(true);
  });

  it("other people's rows, keyed by seq, survive a reload too", async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page(range(1, 2)));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const first = rows()[0]!;
    api.chat.messages.mockResolvedValue(page(range(1, 3)));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(rows()[0]).toBe(first);
  });
});

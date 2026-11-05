import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop } from '../helpers/fake-desktop';
import { api, bodies, createFakeCache, deferred, openConversation, page, range, rows, signedIn, toCached, type FakeCache, desktopAccess } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

let cache: FakeCache;

beforeEach(() => {
  fakeDesktop.reset();
  cache = createFakeCache();
  env.cache = cache;
});

afterEach(cleanup);

const loadOlder = () => screen.queryByRole('button', { name: 'Load older messages' });
const seqs = (from: number, to: number) => range(from, to).map((m) => m.body);

describe('conversation history ranges', () => {
  it('a cached paint that does not reach the fresh page is replaced, not kept beside it (C2)', async () => {
    signedIn();
    cache.cached.set(1, range(101, 150).map(toCached));
    const fresh = deferred<ReturnType<typeof page>>();
    api.chat.messages.mockReturnValue(fresh.promise);
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(bodies()).toEqual(seqs(101, 150));
    await act(async () => fresh.resolve(page(range(251, 300), true)));
    expect(bodies()).toEqual(seqs(251, 300));
    expect(loadOlder()).toBeTruthy();
  });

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

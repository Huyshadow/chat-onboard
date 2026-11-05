import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop } from '../helpers/fake-desktop';
import { api, bodies, createFakeCache, flush, openConversation, page, range, signedIn, type FakeCache, desktopAccess } from './chat-fixtures';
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

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 120)));
const changed = (convId: number, times = 1) =>
  act(() => {
    for (let i = 0; i < times; i++) fakeDesktop.emit('chatChanged', { convId });
  });

describe('Chat tab visibility (P3)', () => {
  it('while the tab is hidden a change neither reloads, caches nor marks read; showing it catches up once', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page(range(1, 2)));
    const view = render(<ChatPanel access={desktopAccess()} visible />);
    await openConversation(1);
    await settle();
    const counts = () => [api.chat.messages.mock.calls.length, vi.mocked(cache.putMessages).mock.calls.length, api.chat.markRead.mock.calls.length];
    const before = counts();

    view.rerender(<ChatPanel access={desktopAccess()} visible={false} />);
    api.chat.messages.mockResolvedValue(page(range(1, 4)));
    changed(1, 3);
    await settle();
    expect(counts()).toEqual(before);
    expect(bodies()).toEqual(['m1', 'm2']);

    view.rerender(<ChatPanel access={desktopAccess()} visible />);
    await waitFor(() => expect(bodies()).toEqual(['m1', 'm2', 'm3', 'm4']));
    await settle();
    expect(counts()).toEqual(before.map((n) => n + 1));
  });

  it('showing the tab again without a change in between does not reload', async () => {
    signedIn();
    const view = render(<ChatPanel access={desktopAccess()} visible />);
    await openConversation(1);
    await settle();
    const calls = api.chat.messages.mock.calls.length;
    view.rerender(<ChatPanel access={desktopAccess()} visible={false} />);
    changed(2);
    view.rerender(<ChatPanel access={desktopAccess()} visible />);
    await settle();
    expect(api.chat.messages).toHaveBeenCalledTimes(calls);
  });

  it('a burst of changes for the open conversation reloads it once', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} visible />);
    await openConversation(1);
    await settle();
    const calls = api.chat.messages.mock.calls.length;
    changed(1, 5);
    await settle();
    expect(api.chat.messages).toHaveBeenCalledTimes(calls + 1);
  });

  it('a burst of changes refreshes the conversation list once', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    await settle();
    const calls = api.chat.conversations.mock.calls.length;
    changed(1);
    changed(2);
    changed(3, 4);
    await settle();
    expect(api.chat.conversations).toHaveBeenCalledTimes(calls + 1);
  });
});

describe('read state after an unseen load (final review #5)', () => {
  const setDocumentVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  afterEach(() => setDocumentVisibility('visible'));

  it('a load the user could not see is marked read once they come back to the tab', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page(range(1, 2)));
    const view = render(<ChatPanel access={desktopAccess()} visible />);
    await openConversation(1);
    await settle();
    const before = api.chat.markRead.mock.calls.length;

    setDocumentVisibility('hidden');
    api.chat.messages.mockResolvedValue(page(range(1, 3)));
    changed(1);
    await settle();
    expect(api.chat.markRead).toHaveBeenCalledTimes(before);

    view.rerender(<ChatPanel access={desktopAccess()} visible={false} />);
    setDocumentVisibility('visible');
    await settle();
    expect(api.chat.markRead).toHaveBeenCalledTimes(before);

    view.rerender(<ChatPanel access={desktopAccess()} visible />);
    await settle();
    expect(api.chat.markRead).toHaveBeenCalledTimes(before + 1);
  });
});

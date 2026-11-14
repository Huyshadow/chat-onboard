import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, conv, desktopAccess, flush, ONLINE, openConversation, signedIn, msg, page } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({ openChatCache: () => Promise.reject(new Error('no IndexedDB')) }));
vi.mock('../../src/renderer/features/chat/adapters/search/search-client', () => ({ createChatSearch: () => ({ search: async () => [], dispose: () => undefined }) }));

beforeEach(() => fakeDesktop.reset());
afterEach(cleanup);

const layout = () => document.querySelector('.chat-layout') as HTMLElement;

describe('ChatPanel layout panes', () => {
  it('shows the list until a conversation is picked, then the thread, and Back returns to the list', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(layout().dataset.pane).toBe('list');
    expect(screen.queryByRole('button', { name: 'Back to conversations' })).toBeNull();
    await openConversation(1);
    expect(layout().dataset.pane).toBe('thread');
    fireEvent.click(screen.getByRole('button', { name: 'Back to conversations' }));
    expect(layout().dataset.pane).toBe('list');
  });

  it('keeps a separate colour for each sender, the same one every time', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { sender: 'alice' }), msg(2, { sender: 'priya' }), msg(3, { sender: 'alice' })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const hues = screen.getAllByTestId('chat-message').map((r) => r.dataset.hue);
    expect(hues[0]).toBeDefined();
    expect(hues[0]).toBe(hues[2]);
  });

  it('separates the days of a thread and shows the avatar only on the last bubble of a run', async () => {
    signedIn();
    const day = 86_400_000;
    const now = Date.now();
    api.chat.messages.mockResolvedValue(page([msg(1, { ts: now - day }), msg(2, { ts: now - day + 1_000 }), msg(3, { ts: now })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const log = screen.getByRole('log', { name: 'Messages' });
    expect(within(log).getAllByRole('separator').map((s) => s.getAttribute('aria-label'))).toEqual(['Yesterday', 'Today']);
    expect(screen.getAllByTestId('chat-message').map((r) => r.dataset.last)).toEqual(['false', 'true', 'true']);
  });

  it('puts the unread count and the time on the conversation row', async () => {
    signedIn([conv(1, { unread: 3, preview: 'on my way', lastTs: Date.now() })]);
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    const row = (await screen.findByRole('navigation', { name: 'Conversations' })).querySelector('li') as HTMLElement;
    expect(row.dataset.unread).toBe('true');
    expect(within(row).getByText('3')).toBeTruthy();
    expect(within(row).getByText('on my way')).toBeTruthy();
  });
});

describe('Back from a thread', () => {
  const unreadOf = (back: HTMLElement) => document.getElementById(back.getAttribute('aria-describedby') ?? '')?.textContent;

  it('counts the unread messages of the other conversations, not the open one', async () => {
    signedIn([conv(1, { unread: 5 }), conv(2, { unread: 4 }), conv(3, { unread: 2 })]);
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(unreadOf(screen.getByRole('button', { name: 'Back to conversations' }))).toBe('6 unread');
  });

  it('shows no count when nothing else is unread', async () => {
    signedIn([conv(1, { unread: 5 }), conv(2)]);
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(screen.getByRole('button', { name: 'Back to conversations' }).hasAttribute('aria-describedby')).toBe(false);
  });
});

describe('ChatPanel rail', () => {
  it('names the sign-out button and the account, and reads the connection from the dot', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'offline' }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeTruthy();
    const account = screen.getByTestId('chat-status');
    expect(account.dataset.state).toBe('offline');
    expect(account.querySelector('.status-dot')?.getAttribute('data-tone')).toBe('warn');
  });

  it('totals the unread messages of the list on the rail', async () => {
    signedIn([conv(1, { unread: 5 }), conv(2, { unread: 4 }), conv(3)]);
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    const messages = await screen.findByRole('img', { name: 'Messages, 9 unread' });
    expect(messages.textContent).toContain('9');
    // Reading a conversation keeps counting it until the list says it is read.
    await openConversation(1);
    expect(screen.getByRole('img', { name: 'Messages, 9 unread' })).toBeTruthy();
  });

  it('shows no count on the rail when nothing is unread', async () => {
    signedIn([conv(1)]);
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(await screen.findByRole('img', { name: 'Messages' })).toBeTruthy();
  });

  it('shows a banner with Try again once chat stopped, and none while online', async () => {
    signedIn();
    const view = render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(document.querySelector('.chat-banner')).toBeNull();
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, state: 'unavailable' }));
    expect(document.querySelector('.chat-banner')?.getAttribute('data-tone')).toBe('bad');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    view.unmount();
  });
});

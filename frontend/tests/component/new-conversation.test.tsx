import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, conv, desktopAccess, flush, signedIn } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { NewConversationDialog, defaultGroupName } from '../../src/renderer/features/chat/presentation/components/NewConversationDialog';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory-port';

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({ openChatCache: () => Promise.reject(new Error('no IndexedDB')) }));
vi.mock('../../src/renderer/features/chat/adapters/search/search-client', () => ({ createChatSearch: () => ({ search: async () => [], dispose: () => undefined }) }));

beforeEach(() => {
  fakeDesktop.reset();
  api.chat.conversationTitles.mockResolvedValue(ok({ items: [] }));
});
afterEach(cleanup);

const bob = { id: 'bob', displayName: 'Bob Tran' };
const priya = { id: 'priya', displayName: 'Priya Shah' };
const lena = { id: 'lena', displayName: 'Lena Ortiz' };

async function openDialog() {
  render(<ChatPanel access={desktopAccess()} />);
  await flush();
  fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
  return screen.getByRole('dialog', { name: 'New conversation' });
}

async function typeQuery(dialog: HTMLElement, text: string) {
  fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Find people' }), { target: { value: text } });
}

describe('conversation titles in the list', () => {
  it('names a conversation after its title, and shows one the chat process has not heard of yet', async () => {
    signedIn([conv(1, { preview: 'hi' })]);
    api.chat.conversationTitles.mockResolvedValue(ok({
      items: [
        { convId: 1, kind: 'direct', title: 'Bob Tran', peer: 'bob', memberCount: 2 },
        { convId: 5, kind: 'group', title: 'Weekend hike', peer: null, memberCount: 4 },
      ],
    }));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    const list = within(await screen.findByRole('navigation', { name: 'Conversations' }));
    expect(await list.findByRole('button', { name: /Bob Tran/ })).toBeTruthy();
    expect(list.getByRole('button', { name: /Weekend hike/ })).toBeTruthy();
    expect(list.queryByText(/Conversation 1/)).toBeNull();
    const rows = list.getAllByRole('listitem');
    expect(rows.find((r) => within(r).queryByText('Weekend hike'))?.getAttribute('data-kind')).toBe('group');
    expect(rows.find((r) => within(r).queryByText('Bob Tran'))?.getAttribute('data-kind')).toBe('direct');
  });

  it('falls back to the number when the titles cannot be had', async () => {
    signedIn([conv(1)]);
    api.chat.conversationTitles.mockResolvedValue(fail('E_CHAT_UNAVAILABLE'));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(await within(await screen.findByRole('navigation', { name: 'Conversations' })).findByRole('button', { name: /Conversation 1/ })).toBeTruthy();
  });
});

describe('New chat dialog: finding people', () => {
  beforeEach(() => signedIn([]));

  it('waits for two letters, then searches and says how many matched', async () => {
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob], total: 38 }));
    const dialog = await openDialog();
    await typeQuery(dialog, 'b');
    await new Promise((r) => setTimeout(r, 350));
    expect(api.chat.searchUsers).not.toHaveBeenCalled();
    await typeQuery(dialog, 'bo');
    await waitFor(() => expect(api.chat.searchUsers).toHaveBeenCalledWith({ query: 'bo' }));
    expect(await within(dialog).findByText('Top 1 of 38')).toBeTruthy();
    expect(within(dialog).getByText('Bob Tran')).toBeTruthy();
  });

  it('says when no one matches, and when the search fails', async () => {
    api.chat.searchUsers.mockResolvedValueOnce(ok({ users: [], total: 0 })).mockResolvedValueOnce(fail('E_CHAT_UNAVAILABLE'));
    const dialog = await openDialog();
    await typeQuery(dialog, 'zz');
    expect(await within(dialog).findByText('No one found')).toBeTruthy();
    await typeQuery(dialog, 'zzz');
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/not responding/);
  });

  it('closes on Escape and on Close', async () => {
    const dialog = await openDialog();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('New chat dialog: a direct chat', () => {
  it('starts a conversation with the person picked and opens it', async () => {
    signedIn([]);
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob], total: 1 }));
    api.chat.createConversation.mockResolvedValue(ok({ convId: 7, kind: 'direct', title: null, created: true }));
    const dialog = await openDialog();
    await typeQuery(dialog, 'bo');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    await waitFor(() => expect(api.chat.createConversation).toHaveBeenCalledWith({ kind: 'direct', members: ['bob'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector<HTMLElement>('.chat-layout')?.dataset.pane).toBe('thread');
    expect(api.chat.conversationTitles.mock.calls.length).toBeGreaterThan(1);
  });

  it('marks a person already chatted with, and opens that chat', async () => {
    signedIn([conv(3)]);
    api.chat.conversationTitles.mockResolvedValue(ok({ items: [{ convId: 3, kind: 'direct', title: 'Bob Tran', peer: 'bob', memberCount: 2 }] }));
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob, priya], total: 2 }));
    api.chat.createConversation.mockResolvedValue(ok({ convId: 3, kind: 'direct', title: null, created: false }));
    const dialog = await openDialog();
    await typeQuery(dialog, 'bo');
    const row = await within(dialog).findByRole('button', { name: /Bob Tran/ });
    expect(within(row).getByText('Already chatting')).toBeTruthy();
    expect(within(await within(dialog).findByRole('button', { name: /Priya Shah/ })).queryByText('Already chatting')).toBeNull();
    fireEvent.click(row);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector<HTMLElement>('.chat-layout')?.dataset.pane).toBe('thread');
  });

  it('shows why a chat could not be started and stays open', async () => {
    signedIn([]);
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob], total: 1 }));
    api.chat.createConversation.mockResolvedValue(fail('E_NOT_FOUND'));
    const dialog = await openDialog();
    await typeQuery(dialog, 'bo');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/not available/);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('New chat dialog: through a DirectoryPort', () => {
  it('renders and creates through a stub DirectoryPort with no desktop access', async () => {
    const stub: DirectoryPort = {
      conversations: vi.fn(async () => ok({ items: [] })),
      searchUsers: vi.fn(async () => ok({ users: [bob], total: 1 })),
      createConversation: vi.fn(async () => ok({ convId: 7, kind: 'direct' as const, title: null, created: true })),
      presence: vi.fn(async () => ok({ online: [] })),
    };
    const onOpen = vi.fn();
    const onClose = vi.fn();
    render(<NewConversationDialog directory={stub} directChats={new Map()} onOpen={onOpen} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'New conversation' });
    await typeQuery(dialog, 'bo');
    await waitFor(() => expect(stub.searchUsers).toHaveBeenCalledWith({ query: 'bo' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    await waitFor(() => expect(stub.createConversation).toHaveBeenCalledWith({ kind: 'direct', members: ['bob'] }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(7));
  });
});

describe('New chat dialog: a group', () => {
  async function groupDialog() {
    signedIn([]);
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob, priya, lena], total: 3 }));
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Group' }));
    return dialog;
  }

  it('needs two people, not a name; chips come off again', async () => {
    const dialog = await groupDialog();
    const create = within(dialog).getByRole('button', { name: 'Create group' }) as HTMLButtonElement;
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Lena Ortiz/ }));
    expect(within(dialog).getByRole('button', { name: 'Remove Lena Ortiz' })).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    expect(create.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Bob Tran' }));
    expect(create.disabled).toBe(true);
  });

  it('creates the group with the title and the people', async () => {
    api.chat.createConversation.mockResolvedValue(ok({ convId: 12, kind: 'group', title: 'Hike', created: true }));
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Lena Ortiz/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Group name (optional)' }), { target: { value: '  Hike ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(api.chat.createConversation).toHaveBeenCalledWith({ kind: 'group', title: 'Hike', members: ['lena', 'bob'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector<HTMLElement>('.chat-layout')?.dataset.pane).toBe('thread');
  });

  it('names the group after its people when no name is typed', async () => {
    api.chat.createConversation.mockResolvedValue(ok({ convId: 13, kind: 'group', title: 'Lena Ortiz, Bob Tran', created: true }));
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Lena Ortiz/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Bob Tran/ }));
    expect(within(dialog).getByRole('textbox', { name: 'Group name (optional)' }).getAttribute('placeholder')).toBe('Lena Ortiz, Bob Tran');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(api.chat.createConversation).toHaveBeenCalledWith({ kind: 'group', title: 'Lena Ortiz, Bob Tran', members: ['lena', 'bob'] }));
  });
});

describe('defaultGroupName', () => {
  const person = (displayName: string) => ({ id: displayName.toLowerCase(), displayName });
  it('joins the names and fits the title limit with a +N tail', () => {
    expect(defaultGroupName([person('Bob'), person('Lena')])).toBe('Bob, Lena');
    const many = Array.from({ length: 30 }, (_, i) => person(`Person ${i}`));
    const name = defaultGroupName(many);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/, Person \d+ \+\d+$/);
  });
});

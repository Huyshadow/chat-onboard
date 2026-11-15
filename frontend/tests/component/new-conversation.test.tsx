import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, conv, desktopAccess, flush, signedIn } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { defaultGroupTitle, NewConversationDialog } from '../../src/renderer/features/chat/presentation/components/NewConversationDialog';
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
  const chips = (dialog: HTMLElement) => within(dialog).queryAllByRole('listitem').filter((li) => li.closest('.chat-chips'));

  it('draws each result as a checkbox row and not as a button', async () => {
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    const lena = await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ });
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(3);
    expect(within(dialog).queryByRole('button', { name: /Lena Ortiz/ })).toBeNull();
    expect((lena as HTMLInputElement).checked).toBe(false);
    expect(lena.closest('label')?.textContent).toMatch(/lena/);
  });

  it('keeps the direct list as buttons with no checkboxes', async () => {
    signedIn([]);
    api.chat.searchUsers.mockResolvedValue(ok({ users: [bob, priya], total: 2 }));
    const dialog = await openDialog();
    await typeQuery(dialog, 'an');
    expect(await within(dialog).findByRole('button', { name: /Bob Tran/ })).toBeTruthy();
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('checking a result adds exactly one chip, and unchecking takes it away', async () => {
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    const box = (await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ })) as HTMLInputElement;
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    expect(chips(dialog)).toHaveLength(1);
    expect(within(chips(dialog)[0]!).getByText('Lena Ortiz')).toBeTruthy();
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(chips(dialog)).toHaveLength(0);
  });

  it('removing a chip unchecks its row, which stays in the results', async () => {
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    const box = (await within(dialog).findByRole('checkbox', { name: /Bob Tran/ })) as HTMLInputElement;
    fireEvent.click(box);
    expect(box.checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Bob Tran' }));
    expect(chips(dialog)).toHaveLength(0);
    expect(box.isConnected).toBe(true);
    expect((within(dialog).getByRole('checkbox', { name: /Bob Tran/ }) as HTMLInputElement).checked).toBe(false);
  });

  it('keeps a person checked when a new search returns them', async () => {
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Priya Shah/ }));
    api.chat.searchUsers.mockResolvedValue(ok({ users: [priya, bob], total: 2 }));
    await typeQuery(dialog, 'pri');
    await waitFor(() => expect(api.chat.searchUsers).toHaveBeenLastCalledWith({ query: 'pri' }));
    await waitFor(() => expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2));
    expect((within(dialog).getByRole('checkbox', { name: /Priya Shah/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole('checkbox', { name: /Bob Tran/ }) as HTMLInputElement).checked).toBe(false);
    expect(chips(dialog)).toHaveLength(1);
  });

  it('needs two people; chips come off again', async () => {
    const dialog = await groupDialog();
    const create = within(dialog).getByRole('button', { name: 'Create group' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ }));
    expect(within(dialog).getByRole('button', { name: 'Remove Lena Ortiz' })).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Bob Tran/ }));
    expect(create.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove Bob Tran' }));
    expect(create.disabled).toBe(true);
  });

  it('names a group left unnamed after its people\'s first names, shown as the placeholder', async () => {
    api.chat.createConversation.mockResolvedValue(ok({ convId: 13, kind: 'group', title: 'Lena, Bob', created: true }));
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ }));
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Bob Tran/ }));
    expect((within(dialog).getByRole('textbox', { name: /^Group name/ }) as HTMLInputElement).placeholder).toBe('Lena, Bob');
    const create = within(dialog).getByRole('button', { name: 'Create group' }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^Group name/ }), { target: { value: '   ' } });
    fireEvent.click(create);
    await waitFor(() => expect(api.chat.createConversation).toHaveBeenCalledWith({ kind: 'group', title: 'Lena, Bob', members: ['lena', 'bob'] }));
  });

  it('creates the group with the title and the people', async () => {
    api.chat.createConversation.mockResolvedValue(ok({ convId: 12, kind: 'group', title: 'Hike', created: true }));
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ }));
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Bob Tran/ }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^Group name/ }), { target: { value: '  Hike ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(api.chat.createConversation).toHaveBeenCalledWith({ kind: 'group', title: 'Hike', members: ['lena', 'bob'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector<HTMLElement>('.chat-layout')?.dataset.pane).toBe('thread');
  });

  it('gives Close and each chip remove a 44px hit area on a real button', async () => {
    const dialog = await groupDialog();
    await typeQuery(dialog, 'an');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Lena Ortiz/ }));
    const close = within(dialog).getByRole('button', { name: 'Close' });
    const remove = within(dialog).getByRole('button', { name: 'Remove Lena Ortiz' });
    for (const button of [close, remove]) {
      expect(button.tagName).toBe('BUTTON');
      expect(button.classList.contains('chat-hit')).toBe(true);
    }
    // happy-dom has no layout: the 44px rule on .chat-hit is asserted in tests/unit/new-chat-css.test.ts.
  });
});

describe('New chat dialog: the frame', () => {
  const stub = (): DirectoryPort => ({
    conversations: vi.fn(async () => ok({ items: [] })),
    searchUsers: vi.fn(async () => ok({ users: [bob, priya], total: 2 })),
    createConversation: vi.fn(async () => ok({ convId: 7, kind: 'direct' as const, title: null, created: true })),
    presence: vi.fn(async () => ok({ online: [] })),
  });

  it('closes on Cancel, in both kinds', () => {
    const onClose = vi.fn();
    render(<NewConversationDialog directory={stub()} directChats={new Map()} onOpen={vi.fn()} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'New conversation' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByRole('button', { name: 'Create group' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Group' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('shows an online dot only for a person whose presence is known', async () => {
    const presence = new Map([['bob', true], ['priya', false]]);
    render(<NewConversationDialog directory={stub()} directChats={new Map()} presence={presence} onOpen={vi.fn()} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: 'New conversation' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Group' }));
    await typeQuery(dialog, 'an');
    const bobRow = (await within(dialog).findByRole('checkbox', { name: /Bob Tran/ })).closest('label')!;
    expect(within(bobRow).getByRole('img', { name: 'Online' })).toBeTruthy();
    expect(within(dialog.querySelector('li:last-child') as HTMLElement).getByRole('img', { name: 'Offline' })).toBeTruthy();
  });
});

describe('defaultGroupTitle', () => {
  const person = (id: string, displayName: string) => ({ id, displayName });

  it('joins first names, and falls back to the account for a blank name', () => {
    expect(defaultGroupTitle([person('anna', 'Anna Davis'), person('chloe', '  Chloe  Davis '), person('x9', ' ')])).toBe('Anna, Chloe, x9');
  });

  it('keeps the title within 64 characters, counting the rest as +N', () => {
    const many = Array.from({ length: 30 }, (_, i) => person(`p${i}`, `Person${i} Davis`));
    const title = defaultGroupTitle(many);
    expect(title.length).toBeLessThanOrEqual(64);
    expect(title).toMatch(/^Person0, Person1, .* \+\d+$/);
    const shown = title.replace(/ \+\d+$/, '').split(', ').length;
    expect(Number(/\+(\d+)$/.exec(title)?.[1])).toBe(30 - shown);
  });
});

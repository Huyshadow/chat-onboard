import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, bodies, composer, conv, convList, createFakeCache, deferred, flush, IDENTITY, msg, ONLINE, openConversation, page, rows, signedIn, toCached, type FakeCache, desktopAccess } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import type { SearchHit } from '../../src/renderer/features/chat/adapters/search/search-core';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null, search: null as null | ((identity: string, query: string) => Promise<SearchHit[] | null>) }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

vi.mock('../../src/renderer/features/chat/adapters/search/search-client', () => ({
  createChatSearch: () => ({ search: (identity: string, query: string) => env.search!(identity, query), dispose: () => undefined }),
}));

let cache: FakeCache;

beforeEach(() => {
  fakeDesktop.reset();
  cache = createFakeCache();
  env.cache = cache;
  env.search = async () => [];
});

afterEach(cleanup);

const OFF = { ...ONLINE, state: 'off', user: null } as const;

function typeCredentials(login: string, password: string) {
  fireEvent.change(screen.getByLabelText('Account name'), { target: { value: login } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
}

describe('ChatPanel sign-in', () => {
  it('shows the login form when chat is off and signs in with the account name and password', async () => {
    api.chat.status.mockResolvedValueOnce(ok(OFF)).mockResolvedValue(ok(ONLINE));
    api.chat.login.mockResolvedValue(ok({ ok: true }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(screen.getByRole('status').textContent).toContain('Opening chat…');
    await screen.findByLabelText('Account name');
    typeCredentials('  bob ', 'pw');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.chat.login).toHaveBeenCalledWith({ login: 'bob', password: 'pw' }));
    expect((await screen.findByTestId('chat-status')).textContent).toContain('bob');
    expect(await screen.findByText('No conversations yet.')).toBeTruthy();
  });

  it.each([
    ['invalid_credentials', 'Invalid account name or password'],
    ['rate_limited', 'Too many attempts, try again in a minute'],
    ['unavailable', 'Sign-in is unavailable, try again in a moment'],
  ] as const)('shows the account service\'s refusal %s', async (code, copy) => {
    api.chat.status.mockResolvedValue(ok(OFF));
    api.chat.login.mockResolvedValue(ok({ ok: false, code }));
    render(<ChatPanel access={desktopAccess()} />);
    await screen.findByLabelText('Account name');
    typeCredentials('bob', 'bad');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(copy);
  });

  it('shows an IPC failure of the login', async () => {
    api.chat.status.mockResolvedValue(ok(OFF));
    api.chat.login.mockResolvedValue(fail('E_NOT_SAVED'));
    render(<ChatPanel access={desktopAccess()} />);
    await screen.findByLabelText('Account name');
    typeCredentials('bob', 'pw');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be saved/);
  });

  it('a session the server ended shows the login with the session-ended notice', async () => {
    api.chat.status.mockResolvedValue(ok({ ...OFF, state: 'signedOut' }));
    render(<ChatPanel access={desktopAccess()} />);
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe('Your session ended, please sign in again');
    expect(screen.getByLabelText('Account name')).toBeTruthy();
  });

  it('a status event that ends the session switches a signed-in panel to the login', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    act(() => fakeDesktop.emit('chatStatus', { ...OFF, state: 'signedOut' }));
    expect(await screen.findByLabelText('Account name')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Your session ended, please sign in again');
  });

  it('a status event wins over the snapshot, and the header follows status events', async () => {
    const snapshot = deferred<ReturnType<typeof ok<typeof ONLINE>>>();
    api.chat.status.mockReturnValue(snapshot.promise);
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, pending: 2 }));
    await act(async () => snapshot.resolve(ok({ ...ONLINE, state: 'offline' })));
    const header = screen.getByTestId('chat-status');
    expect(header.dataset.state).toBe('online');
    expect(header.textContent).toContain('2 unsent');
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, state: 'syncing' }));
    expect(screen.getByTestId('chat-status').textContent).toContain('Catching up on cs-1');
  });

  it('signs out and clears the cached identity', async () => {
    signedIn();
    api.chat.logout.mockResolvedValue(ok({ notice: null }));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    api.chat.status.mockResolvedValue(ok(OFF));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(cache.clearIdentity).toHaveBeenCalledWith(IDENTITY));
    expect(api.chat.logout).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('says so on the login when the server could not be told of the sign-out', async () => {
    signedIn();
    api.chat.logout.mockResolvedValue(ok({ notice: 'Signed out on this device; the server will expire the session.' }));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    api.chat.status.mockResolvedValue(ok(OFF));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe('Signed out on this device; the server will expire the session.');
  });
});

describe('ChatPanel shell', () => {
  it('shows the Desktop tag and the device from the status', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    // The tag is in the account popover on the rail.
    fireEvent.click(await screen.findByRole('button', { name: /^Account: .* \(Desktop\)$/ }));
    const tag = (await screen.findByText('Desktop')).closest('.platform-tag')!;
    expect(tag.getAttribute('title')).toBe('electron-abc');
    // A status push that changes only the device re-renders the header.
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, device: 'electron-xyz' }));
    expect(screen.getByText('Desktop').closest('.platform-tag')!.getAttribute('title')).toBe('electron-xyz');
  });

  it('still shows the blocked screen and Reset flow for key_lost', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'key_lost' }));
    api.chat.resetData.mockResolvedValue(ok({ ...ONLINE, state: 'offline' }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    const blocked = await screen.findByTestId('chat-status');
    expect(blocked.dataset.state).toBe('key_lost');
    expect(screen.queryByText('Desktop')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset chat data' }));
    expect(screen.getByText('Delete local chat data?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.chat.resetData).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('chat-status').dataset.state).toBe('offline'));
  });

  it('a failed sign-out keeps the chat and shows the error alert', async () => {
    signedIn();
    api.chat.logout.mockResolvedValue(fail('E_NOT_SAVED'));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be saved/);
    expect(screen.getByTestId('chat-status').dataset.state).toBe('online');
    expect(screen.queryByLabelText('Account name')).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Search messages' })).toBeTruthy();
  });
});

describe('ChatPanel conversations', () => {
  it('lists conversations with unread counts and previews, and reloads on a change', async () => {
    signedIn([conv(1, { unread: 3, preview: 'hello there' }), conv(2)]);
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(await convList().findByText('hello there')).toBeTruthy();
    expect(convList().getByRole('button', { name: /Conversation 1/ }).textContent).toContain('3');
    api.chat.conversations.mockResolvedValue(ok({ items: [conv(1), conv(2), conv(3)] }));
    act(() => fakeDesktop.emit('chatChanged', { convId: 3 }));
    expect(await convList().findByRole('button', { name: /Conversation 3/ })).toBeTruthy();
  });

  it('a first list load that failed is retried when chat comes online (final review #3)', async () => {
    signedIn();
    api.chat.conversations.mockResolvedValueOnce(fail('E_CHAT_UNAVAILABLE'));
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    expect(convList().queryByRole('button', { name: /Conversation 1/ })).toBeNull();
    api.chat.conversations.mockResolvedValue(ok({ items: [conv(1)] }));
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, state: 'syncing' }));
    act(() => fakeDesktop.emit('chatStatus', ONLINE));
    expect(await convList().findByRole('button', { name: /Conversation 1/ })).toBeTruthy();
  });

  it('opens a conversation: loads the newest page, marks it read, caches it', async () => {
    signedIn([conv(1), conv(2)]);
    api.chat.messages.mockResolvedValue(page([msg(1), msg(2, { sender: 'bob', mine: true })]));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByText('Pick a conversation to start.')).toBeTruthy();
    await openConversation(1);
    expect(api.chat.messages).toHaveBeenCalledWith({ convId: 1, limit: 50 });
    expect(bodies()).toEqual(['m1', 'm2']);
    expect(rows()[1]!.dataset.mine).toBe('true');
    expect(api.chat.markRead).toHaveBeenCalledWith(1);
    expect(cache.putMessages).toHaveBeenCalledWith(IDENTITY, [msg(1), msg(2, { sender: 'bob', mine: true })]);
    expect(convList().getByRole('button', { name: /Conversation 1/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();
  });

  it('paints from the cache first, then replaces it with the chat process page', async () => {
    signedIn();
    cache.cached.set(1, [msg(1, { body: 'cached' })].map(toCached));
    const fresh = deferred<ReturnType<typeof page>>();
    api.chat.messages.mockReturnValue(fresh.promise);
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(bodies()).toEqual(['cached']);
    await act(async () => fresh.resolve(page([msg(1), msg(2)])));
    expect(bodies()).toEqual(['m1', 'm2']);
  });

  it('reloads the open conversation when it changes', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1)]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    api.chat.messages.mockResolvedValue(page([msg(1), msg(2)]));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(bodies()).toEqual(['m1', 'm2']));
  });

  it('loads older messages and hides the button when none remain', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(51), msg(52)], true));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    api.chat.messages.mockResolvedValue(page([msg(49), msg(50)], false));
    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    await waitFor(() => expect(bodies()).toEqual(['m49', 'm50', 'm51', 'm52']));
    expect(api.chat.messages).toHaveBeenLastCalledWith({ convId: 1, beforeSeq: 51, limit: 50 });
    expect(screen.queryByRole('button', { name: 'Load older messages' })).toBeNull();
  });

  it('shows search hits instead of the list while the box has text', async () => {
    signedIn();
    env.search = async () => [{ convId: 1, seq: 4, sender: 'alice', body: 'gặp nhé', ts: 4 }];
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search messages' }), { target: { value: 'gap' } });
    expect(await convList().findByText('gặp nhé')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search messages' }), { target: { value: '' } });
    expect(await convList().findByRole('button', { name: /Conversation 1/ })).toBeTruthy();
  });
});

describe('ChatPanel search', () => {
  it('an answer that lands after the box was cleared is dropped (C10)', async () => {
    signedIn();
    const answer = deferred<SearchHit[] | null>();
    const search = vi.fn(() => answer.promise);
    env.search = search;
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    const box = screen.getByRole('searchbox', { name: 'Search messages' });
    fireEvent.change(box, { target: { value: 'gap' } });
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    fireEvent.change(box, { target: { value: '' } });
    await act(async () => answer.resolve([{ convId: 1, seq: 4, sender: 'alice', body: 'late hit', ts: 4 }]));
    expect(convList().queryByText('late hit')).toBeNull();
    expect(convList().getByRole('button', { name: /Conversation 1/ })).toBeTruthy();
  });
});

describe('ChatPanel composer', () => {
  it('sends on Enter, clears the draft, and reuses the request key after a failure', async () => {
    signedIn();
    api.chat.send.mockResolvedValueOnce(fail('E_CHAT_UNAVAILABLE')).mockResolvedValueOnce(ok({ clientMsgId: 'c1' }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: ' hi ' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toMatch(/not responding/);
    expect(composer().value).toBe(' hi ');
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(composer().value).toBe(''));
    const [first, second] = api.chat.send.mock.calls.map(([req]) => req);
    expect(first).toMatchObject({ convId: 1, body: 'hi' });
    expect(second!.requestKey).toBe(first!.requestKey);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('draws the bubble as sending before the chat process has saved it, then takes the saved row', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1)]));
    const answer = deferred<ReturnType<typeof ok<{ clientMsgId: string }>>>();
    api.chat.send.mockReturnValue(answer.promise);
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'hi' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    // No answer and no page read yet: the bubble is already there, and the box is empty.
    expect(bodies()).toEqual(['m1', 'hi']);
    expect(rows()[1]!.dataset.state).toBe('pending');
    expect(composer().value).toBe('');
    expect(api.chat.messages).toHaveBeenCalledTimes(1);
    api.chat.messages.mockResolvedValue(page([msg(1), msg(0, { seq: null, clientMsgId: 'c1', sender: 'bob', mine: true, state: 'pending', body: 'hi' })]));
    await act(async () => answer.resolve(ok({ clientMsgId: 'c1' })));
    expect(bodies()).toEqual(['m1', 'hi']);
  });

  it('a refused send takes the bubble away and gives the text back', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1)]));
    api.chat.send.mockResolvedValueOnce(fail('E_CHAT_UNAVAILABLE'));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'hi' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(bodies()).toEqual(['m1', 'hi']);
    expect((await screen.findByRole('alert')).textContent).toMatch(/not responding/);
    expect(bodies()).toEqual(['m1']);
    expect(composer().value).toBe('hi');
  });

  it('Shift+Enter does not send', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'hi' } });
    fireEvent.keyDown(composer(), { key: 'Enter', shiftKey: true });
    expect(api.chat.send).not.toHaveBeenCalled();
  });

  it('Attach sends the draft as the caption and clears it once queued', async () => {
    signedIn();
    api.chat.attach.mockResolvedValue(ok({ clientMsgId: 'c1', queued: true }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'look' } });
    expect(screen.getByText('Attach sends this text as the caption.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    await waitFor(() => expect(composer().value).toBe(''));
    expect(api.chat.attach).toHaveBeenCalledWith(expect.objectContaining({ convId: 1, caption: 'look' }));
  });

  it('restores the saved draft and saves it again on leaving the conversation', async () => {
    signedIn([conv(1), conv(2)]);
    cache.drafts.set(`${IDENTITY}:1`, 'half typed');
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    await waitFor(() => expect(composer().value).toBe('half typed'));
    fireEvent.change(composer(), { target: { value: 'half typed more' } });
    await openConversation(2);
    expect(cache.saveDraft).toHaveBeenCalledWith(IDENTITY, 1, 'half typed more');
  });
});

describe('ChatPanel under StrictMode', () => {
  it('restores the saved draft even though effects run twice, and never wipes it (C11)', async () => {
    signedIn();
    cache.drafts.set(`${IDENTITY}:1`, 'half typed');
    const view = render(
      <StrictMode>
        <ChatPanel access={desktopAccess()} />
      </StrictMode>,
    );
    await openConversation(1);
    await waitFor(() => expect(cache.loadDraft).toHaveBeenCalledTimes(2));
    await flush();
    expect(composer().value).toBe('half typed');
    view.unmount();
    expect(cache.saveDraft).not.toHaveBeenCalledWith(IDENTITY, 1, '');
    expect(cache.drafts.get(`${IDENTITY}:1`)).toBe('half typed');
  });
});

describe('ChatPanel reactions (desktop multi-react)', () => {
  it('draws the stored reacts, sends a tap and a clear, and shows each live change at once', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: [{ userId: 'alice', reactKey: 'heart', count: 2 }] }), msg(2)]));
    api.chat.react.mockResolvedValue(ok({ reacted: true }));
    api.chat.clearReacts.mockResolvedValue(ok({ reacted: true }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(screen.getByRole('button', { name: 'Reactions: Heart 2' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'React to message' })).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: 'React to message' })[1]!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Haha' }));
    await waitFor(() => expect(api.chat.react).toHaveBeenCalledWith({ convId: 1, seq: 2, reactId: expect.any(String) }));

    // The chat process says what message 2 shows now: my tap, still on its way. Another conversation's change is ignored.
    act(() => fakeDesktop.emit('chatReactsChanged', { convId: 1, seq: 2, reacts: { rows: [{ userId: IDENTITY, reactKey: 'haha', count: 1 }], pending: true, failed: false } }));
    act(() => fakeDesktop.emit('chatReactsChanged', { convId: 7, seq: 1, reacts: { rows: [], pending: false, failed: false } }));
    expect(screen.getByRole('button', { name: 'Reactions: Haha 1, sending' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reactions: Heart 2' })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove my reactions' }));
    await waitFor(() => expect(api.chat.clearReacts).toHaveBeenCalledWith({ convId: 1, seq: 2 }));
  });

  it('a message that is not sent yet has no picker', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(0, { seq: null, clientMsgId: 'c9', sender: IDENTITY, mine: true, state: 'pending' })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(screen.queryByRole('button', { name: 'React to message' })).toBeNull();
  });
});

describe('ChatPanel message states', () => {
  it('a failed message offers Retry and Discard by client id', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1), msg(0, { seq: null, clientMsgId: 'c9', sender: 'bob', mine: true, state: 'failed', body: 'oops' })]));
    api.chat.retry.mockResolvedValue(ok({ retried: true }));
    api.chat.discard.mockResolvedValue(fail('E_CHAT_UNAVAILABLE'));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(rows()[1]!.textContent).toContain('Not sent');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.chat.retry).toHaveBeenCalledWith('c9'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(api.chat.discard).toHaveBeenCalledWith('c9'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/not responding/);
  });

  it('a sent message of mine has no Retry or Discard', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { clientMsgId: 'c1', sender: 'bob', mine: true })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(rows()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows upload progress for an uploading attachment', async () => {
    signedIn();
    const uploading = msg(0, { seq: null, clientMsgId: 'c1', sender: 'bob', mine: true, state: 'uploading', body: '', attachment: { mediaId: null, name: 'a.png', size: 1_000, kind: 'image' } });
    api.chat.messages.mockResolvedValue(page([msg(1), uploading]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const bar = () => screen.getByLabelText('Uploading a.png');
    expect(bar().getAttribute('aria-valuetext')).toBe('Preparing…');
    act(() => fakeDesktop.emit('chatUploadProgress', { clientMsgId: 'c1', done: 1, total: 2 }));
    expect(bar().getAttribute('aria-valuetext')).toBe('Uploading… 50%');
    act(() => fakeDesktop.emit('chatUploadProgress', { clientMsgId: 'c1', done: 2, total: 2 }));
    expect(bar().getAttribute('aria-valuetext')).toBe('Preparing…');
  });

  it('draws a sent image attachment and a file row with Save as…', async () => {
    signedIn();
    const ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
    api.chat.messages.mockResolvedValue(
      page([msg(1, { body: '', attachment: { mediaId: ID, name: 'a.png', size: 5, kind: 'image' } }), msg(2, { body: '', attachment: { mediaId: ID, name: 'r.pdf', size: 2048, kind: 'file' } })]),
    );
    api.chat.saveAttachment.mockResolvedValue(ok({ saved: true }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(screen.getByRole<HTMLImageElement>('img', { name: 'a.png' }).getAttribute('src')).toBe(`media://m/${ID}`);
    const file = screen.getAllByTestId('chat-attachment').find((a) => a.dataset.kind === 'file')!;
    expect(file.textContent).toContain('PDF');
    expect(file.textContent).toContain('2.0 KB');
    fireEvent.click(screen.getAllByRole('button', { name: 'Save as…' })[1]!);
    await waitFor(() => expect(api.chat.saveAttachment).toHaveBeenCalledWith(ID));
  });
});

describe('ChatPanel keystore states', () => {
  const KEY_LOST =
    'The key that protects your chat data could not be read. Relaunch DeskFlow and try again first; a denied keychain prompt looks like this. If it stays missing, reset chat data to start again; unsent messages are lost.';

  it('explains a missing keychain and offers no reset', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'keystore_unavailable' }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByText('Chat needs the system keychain to protect its data, and it is not available on this computer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset chat data' })).toBeNull();
  });

  it('keeps Sign out and a non-destructive Try again in both keystore states', async () => {
    for (const state of ['keystore_unavailable', 'key_lost'] as const) {
      api.chat.status.mockResolvedValue(ok({ ...ONLINE, state }));
      api.chat.tryAgain.mockClear();
      api.chat.tryAgain.mockResolvedValue(ok({ ...ONLINE, state: 'online' }));
      const view = render(<ChatPanel access={desktopAccess()} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(api.chat.tryAgain).toHaveBeenCalled());
      expect(api.chat.resetData).not.toHaveBeenCalled();
      view.unmount();
      cleanup();
      api.chat.status.mockResolvedValue(ok({ ...ONLINE, state }));
      api.chat.logout.mockClear();
      api.chat.logout.mockResolvedValue(ok({ notice: null }));
      render(<ChatPanel access={desktopAccess()} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
      await waitFor(() => expect(api.chat.logout).toHaveBeenCalled());
      cleanup();
    }
  });

  it('db_newer says to update the app, with Sign out and no Try again or Reset', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_newer' }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByText('This chat data was written by a newer DeskFlow. Update DeskFlow to open it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset chat data' })).toBeNull();
  });

  it('db_failed offers Try again, Reset and Sign out', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_failed' }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset chat data' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('unavailable keeps the history and offers Try again beside Sign out', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'unavailable' }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('Reset in db_failed asks for confirmation; cancelling calls nothing', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_failed' }));
    render(<ChatPanel access={desktopAccess()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset chat data' }));
    expect(screen.getByText('Delete local chat data?')).toBeTruthy();
    expect(api.chat.resetData).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Delete local chat data?')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset chat data' })).toBeTruthy();
    expect(api.chat.resetData).not.toHaveBeenCalled();
  });

  it('resets once, disables the button in flight, and shows the returned status', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'key_lost' }));
    const reply = deferred<ReturnType<typeof ok<typeof ONLINE>>>();
    api.chat.resetData.mockReturnValue(reply.promise);
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel access={desktopAccess()} />);
    expect(await screen.findByText(KEY_LOST)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset chat data' }));
    const button = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(api.chat.resetData).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    await act(async () => reply.resolve(ok({ ...ONLINE, state: 'offline' })));
    expect(screen.queryByText(KEY_LOST)).toBeNull();
    expect((await screen.findByTestId('chat-status')).getAttribute('data-state')).toBe('offline');
  });

  it.each(['E_NOT_SAVED', 'E_CHAT_NOT_CONFIGURED', 'E_FORBIDDEN'] as const)('says the reset failed on %s and re-enables the button', async (code) => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'key_lost' }));
    api.chat.resetData.mockResolvedValue(fail(code));
    render(<ChatPanel access={desktopAccess()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset chat data' }));
    const button = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe('Chat data could not be reset. Try again.');
    expect(button.disabled).toBe(false);
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, bodies, composer, conv, convList, createFakeCache, deferred, flush, IDENTITY, msg, ONLINE, openConversation, page, rows, signedIn, toCached, type FakeCache } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/components/ChatPanel';
import type { SearchHit } from '../../src/renderer/features/chat/search/search-core';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null, search: null as null | ((identity: string, query: string) => Promise<SearchHit[] | null>) }));

vi.mock('../../src/renderer/features/chat/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

vi.mock('../../src/renderer/features/chat/search/search-client', () => ({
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

describe('ChatPanel sign-in', () => {
  it('shows the sign-in form when chat is off and signs in with a normalised name', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'off', user: null, server: null }));
    api.chat.configure.mockResolvedValue(ok(ONLINE));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel />);
    expect(screen.getByText('Loading…')).toBeTruthy();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: '  Bob ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith({ user: 'bob', server: 'localhost:7001' }));
    expect((await screen.findByTestId('chat-status')).textContent).toContain('bob');
    expect(await screen.findByText('No conversations yet.')).toBeTruthy();
  });

  it('shows a sign-in error', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'off', user: null, server: null }));
    api.chat.configure.mockResolvedValue(fail('E_VALIDATION'));
    render(<ChatPanel />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: 'bob' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/lowercase name/);
  });

  it('a status event wins over the snapshot, and the header follows status events', async () => {
    const snapshot = deferred<ReturnType<typeof ok<typeof ONLINE>>>();
    api.chat.status.mockReturnValue(snapshot.promise);
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel />);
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
    api.chat.configure.mockResolvedValue(ok({ ...ONLINE, state: 'off', user: null, server: null }));
    render(<ChatPanel />);
    await flush();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(cache.clearIdentity).toHaveBeenCalledWith(IDENTITY));
    expect(api.chat.configure).toHaveBeenCalledWith(null);
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
  });
});

describe('ChatPanel conversations', () => {
  it('lists conversations with unread counts and previews, and reloads on a change', async () => {
    signedIn([conv(1, { unread: 3, preview: 'hello there' }), conv(2)]);
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
    render(<ChatPanel />);
    await openConversation(1);
    expect(bodies()).toEqual(['cached']);
    await act(async () => fresh.resolve(page([msg(1), msg(2)])));
    expect(bodies()).toEqual(['m1', 'm2']);
  });

  it('reloads the open conversation when it changes', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1)]));
    render(<ChatPanel />);
    await openConversation(1);
    api.chat.messages.mockResolvedValue(page([msg(1), msg(2)]));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(bodies()).toEqual(['m1', 'm2']));
  });

  it('loads older messages and hides the button when none remain', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(51), msg(52)], true));
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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

  it('Shift+Enter does not send', async () => {
    signedIn();
    render(<ChatPanel />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'hi' } });
    fireEvent.keyDown(composer(), { key: 'Enter', shiftKey: true });
    expect(api.chat.send).not.toHaveBeenCalled();
  });

  it('Attach sends the draft as the caption and clears it once queued', async () => {
    signedIn();
    api.chat.attach.mockResolvedValue(ok({ clientMsgId: 'c1', queued: true }));
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
        <ChatPanel />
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

describe('ChatPanel message states', () => {
  it('a failed message offers Retry and Discard by client id', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1), msg(0, { seq: null, clientMsgId: 'c9', sender: 'bob', mine: true, state: 'failed', body: 'oops' })]));
    api.chat.retry.mockResolvedValue(ok({ retried: true }));
    api.chat.discard.mockResolvedValue(fail('E_CHAT_UNAVAILABLE'));
    render(<ChatPanel />);
    await openConversation(1);
    expect(rows()[1]!.textContent).toContain('not sent');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.chat.retry).toHaveBeenCalledWith('c9'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(api.chat.discard).toHaveBeenCalledWith('c9'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/not responding/);
  });

  it('a sent message of mine has no Retry or Discard', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { clientMsgId: 'c1', sender: 'bob', mine: true })]));
    render(<ChatPanel />);
    await openConversation(1);
    expect(rows()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows upload progress for an uploading attachment', async () => {
    signedIn();
    const uploading = msg(0, { seq: null, clientMsgId: 'c1', sender: 'bob', mine: true, state: 'uploading', body: '', attachment: { mediaId: null, name: 'a.png', size: 1_000, kind: 'image' } });
    api.chat.messages.mockResolvedValue(page([msg(1), uploading]));
    render(<ChatPanel />);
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
    render(<ChatPanel />);
    await openConversation(1);
    expect(screen.getByRole<HTMLImageElement>('img', { name: 'a.png' }).getAttribute('src')).toBe(`media://m/${ID}`);
    const file = screen.getAllByTestId('chat-attachment').find((a) => a.dataset.kind === 'file')!;
    expect(file.textContent).toContain('PDF');
    expect(file.textContent).toContain('2.0 KB');
    fireEvent.click(screen.getAllByRole('button', { name: 'Save as…' })[1]!);
    await waitFor(() => expect(api.chat.saveAttachment).toHaveBeenCalledWith(ID));
  });
});

describe('ChatPanel migration states', () => {
  it('migrating shows the banner with progress, keeps the list, and disables send', async () => {
    signedIn();
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'migrating', migration: { done: 3, total: 10 } }));
    render(<ChatPanel />);
    await openConversation(1);
    const live = screen.getByRole('status');
    expect(live.textContent).toBe('Moving your chat history into the encrypted store…');
    expect(screen.getByTestId('chat-migration-count').textContent).toBe(' 3 of 10');
    expect(live.contains(screen.getByTestId('chat-migration-count'))).toBe(false);
    const banner = live.parentElement!;
    expect(banner.textContent).toBe('Moving your chat history into the encrypted store… 3 of 10');
    expect(convList().getByRole('button', { name: /Conversation 1\b/ })).toBeTruthy();
    expect(composer().disabled).toBe(true);
    expect(composer().getAttribute('aria-describedby')).toContain(banner.id);
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Attach/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('migrating without a total drops the count', async () => {
    signedIn();
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'migrating', migration: { done: 0, total: 0 } }));
    render(<ChatPanel />);
    await flush();
    expect(screen.getByRole('status').textContent).toBe('Moving your chat history into the encrypted store…');
    expect(screen.queryByTestId('chat-migration-count')).toBeNull();
  });

  it('progress changes leave the live region untouched', async () => {
    signedIn();
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'migrating', migration: { done: 3, total: 10 } }));
    render(<ChatPanel />);
    await flush();
    const live = screen.getByRole('status');
    const seen: string[] = [];
    new MutationObserver((records) => records.forEach((r) => seen.push(r.type))).observe(live, { childList: true, characterData: true, subtree: true });
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'migrating', migration: { done: 7, total: 10 } }));
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, state: 'migrating', migration: { done: 7, total: 10 } }));
    await flush();
    expect(screen.getByTestId('chat-migration-count').textContent).toBe(' 7 of 10');
    expect(seen).toEqual([]);
  });

  it('migration_failed shows the copy with Try again and Sign out; Try again calls configure with the saved identity', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'migration_failed' }));
    api.chat.configure.mockResolvedValue(ok({ ...ONLINE, state: 'migrating', migration: { done: 0, total: 0 } }));
    render(<ChatPanel />);
    expect(await screen.findByText('Your older chat history could not be moved. Try again — signing out leaves it behind.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset chat data' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith({ user: ONLINE.user, server: ONLINE.server }));
  });
});

describe('ChatPanel keystore states', () => {
  const KEY_LOST =
    'The key that protects your chat data could not be read. Relaunch DeskFlow and try again first; a denied keychain prompt looks like this. If it stays missing, reset chat data to start again; unsent messages are lost.';

  it('explains a missing keychain and offers no reset', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'keystore_unavailable' }));
    render(<ChatPanel />);
    expect(await screen.findByText('Chat needs the system keychain to protect its data, and it is not available on this computer.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reset chat data' })).toBeNull();
  });

  it('keeps Sign out and a non-destructive Try again in both keystore states', async () => {
    for (const state of ['keystore_unavailable', 'key_lost'] as const) {
      api.chat.status.mockResolvedValue(ok({ ...ONLINE, state }));
      api.chat.configure.mockClear();
      api.chat.configure.mockResolvedValue(ok({ ...ONLINE, state: 'online' }));
      const view = render(<ChatPanel />);
      fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith({ user: ONLINE.user, server: ONLINE.server }));
      expect(api.chat.resetData).not.toHaveBeenCalled();
      view.unmount();
      cleanup();
      api.chat.status.mockResolvedValue(ok({ ...ONLINE, state }));
      api.chat.configure.mockClear();
      api.chat.configure.mockResolvedValue(ok({ ...ONLINE, state: 'off', user: null, server: null }));
      render(<ChatPanel />);
      fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
      await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith(null));
      cleanup();
    }
  });

  it('db_newer says to update the app, with Sign out and no Try again or Reset', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_newer' }));
    render(<ChatPanel />);
    expect(await screen.findByText('This chat data was written by a newer DeskFlow. Update DeskFlow to open it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset chat data' })).toBeNull();
  });

  it('db_failed offers Try again, Reset and Sign out', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_failed' }));
    render(<ChatPanel />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reset chat data' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('unavailable keeps the history and offers Try again beside Sign out', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'unavailable' }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    render(<ChatPanel />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('Reset in db_failed asks for confirmation; cancelling calls nothing', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'db_failed' }));
    render(<ChatPanel />);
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
    render(<ChatPanel />);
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
    render(<ChatPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset chat data' }));
    const button = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe('Chat data could not be reset. Try again.');
    expect(button.disabled).toBe(false);
  });
});

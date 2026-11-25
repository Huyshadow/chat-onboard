import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebChat } from '../../src/renderer/web/WebChat';
import type { WebChatApi } from '../../src/renderer/features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebAuthApi } from '../../src/renderer/features/chat/adapters/web/auth-api';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory-port';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import { INVALID_CREDENTIALS, SESSION_ENDED, SIGNED_OUT_LOCALLY } from '../../src/shared/domain/auth-copy';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);

type Api = Omit<WebChatApi, 'loaded' | 'newId' | 'send'>;
/**
 * The page's `loaded()` is what its last answer held; a stub api only has to say what it answers. The Worker's ids
 * are 5001, 5002, …, and a send goes through `action` and answers with the id it was given.
 */
function withLoaded(api: Api): WebChatApi {
  let held: readonly ChatViewMessage[] = [];
  let minted = 5_000;
  const action: WebChatApi['action'] = async (a, convId) => { const s = await api.action(a, convId); held = s.messages; return s; };
  return {
    snapshot: async (convId) => { const s = await api.snapshot(convId); held = s.messages; return s; },
    action,
    newId: async () => String(++minted),
    send: async (a, convId) => ({ snapshot: await action(a, convId), clientMsgId: a.clientMsgId }),
    loaded: () => held,
  };
}
const access = (api: Api) => createBrowserChatAccess(withLoaded(api));

const ok = <T,>(data: T) => ({ ok: true as const, data });
const fail = (code: string) => ({ ok: false as const, error: { code } });
/** A directory that knows nobody; tests that care pass what they need. */
const stub = (over: Partial<DirectoryPort> = {}): DirectoryPort => ({
  conversations: async () => ok({ items: [] }),
  searchUsers: async () => ok({ users: [], total: 0 }),
  createConversation: async () => fail('E_CHAT_UNAVAILABLE'),
  presence: async () => fail('E_CHAT_UNAVAILABLE'),
  ...over,
});
const noDirectory = () => stub();
const openConversation = async (name: RegExp = /Conversation 1\b/) => fireEvent.click(await screen.findByRole('button', { name }));
const online: WebChatSnapshot = {
  state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1],
  messages: [{ key: '1:1', convId: 1, seq: 1, sender: 'bob', body: '<img src=x onerror=alert(1)> pong', ts: 1, state: 'sent', attachment: null }],
};

const ALICE = { id: 'alice', displayName: 'Alice' };
/** A bridge that remembers nobody: the login form shows at once. */
function anonymous(over: Partial<WebAuthApi> = {}): WebAuthApi {
  return { session: async () => ({ user: null, notice: null }), login: async () => ALICE, logout: async () => ({ notice: null }), ...over };
}
const typeCredentials = (login: string, password: string) => {
  fireEvent.change(screen.getByLabelText('Account name'), { target: { value: login } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
};

describe('browser chat screen', () => {
  it('signs in, opens a conversation, renders peer text safely and signs out', async () => {
    let current = SIGNED_OUT;
    const api: Api = {
      snapshot: async () => current,
      action: async (action) => {
        current = action.type === 'configure' ? online : SIGNED_OUT;
        return current;
      },
    };
    const logins: [string, string][] = [];
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous({ login: async (l, p) => { logins.push([l, p]); return ALICE; } })} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByLabelText('Server')).toBeNull();
    typeCredentials('alice', 'pw');
    await openConversation();
    // The message is in the thread and, as the preview, in the list.
    await within(await screen.findByRole('log', { name: 'Messages' })).findByText(online.messages[0]!.body);
    expect(document.querySelector('.chat-messages img')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Conversations' })).toBeTruthy();
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('online');
    expect(logins).toEqual([['alice', 'pw']]);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in' });
  });

  it('shows what is loading while the bridge says who this browser is, then restores the signed-in account', async () => {
    let answer: (v: { user: typeof ALICE | null; notice: string | null }) => void = () => {};
    const configured: WebAction[] = [];
    const api: Api = { snapshot: async () => (configured.length ? online : SIGNED_OUT), action: async (a) => { configured.push(a); return online; } };
    const auth = anonymous({ session: () => new Promise((r) => { answer = r; }) });
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={auth} pollMs={60_000} />);
    expect(screen.getByRole('status').textContent).toContain('Restoring your session…');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    answer({ user: ALICE, notice: null });
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    expect(configured).toEqual([{ type: 'configure', user: 'alice' }]);
    // The rail names the account on its button and in its popover, and again in the status reading for screen readers.
    fireEvent.click(screen.getByRole('button', { name: 'Account: Alice (Browser)' }));
    expect(document.querySelector('.app-account-name')!.textContent).toBe('Alice');
    // The browser keeps no read state: the rail shows Messages with no count.
    expect(screen.getByRole('img', { name: 'Messages' }).querySelector('.app-rail-badge')).toBeNull();
  });

  it('never flashes the login form at a restored session while the chat opens', async () => {
    let snapshot: WebChatSnapshot = SIGNED_OUT;
    const api: Api = { snapshot: async () => snapshot, action: async () => snapshot };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }) })} pollMs={20} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Opening chat…'));
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    snapshot = online;
    await screen.findByRole('button', { name: /Conversation 1\b/ });
  });

  it('does not show a browser-session note under the list', async () => {
    const api: Api = { snapshot: async () => online, action: async () => online };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }) })} pollMs={20} />);
    await screen.findByRole('navigation', { name: 'Conversations' });
    expect(screen.queryByText('About browser sessions')).toBeNull();
  });

  it('keeps asking, and says so, when the bridge cannot be reached', async () => {
    const auth = anonymous({ session: async () => { throw new Error('down'); } });
    render(<WebChat createDirectory={noDirectory} access={access({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Reconnecting…'));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('shows the reason a restored session ended on the login form', async () => {
    const auth = anonymous({ session: async () => ({ user: null, notice: SESSION_ENDED }) });
    render(<WebChat createDirectory={noDirectory} access={access({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe(SESSION_ENDED);
  });

  it('shows the login error and stays on the form after a wrong password', async () => {
    const auth = anonymous({ login: async () => { throw new Error(INVALID_CREDENTIALS); } });
    render(<WebChat createDirectory={noDirectory} access={access({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    typeCredentials('alice', 'nope');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(INVALID_CREDENTIALS);
    expect(alert.closest('form.chat-signin')).not.toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('signing out tells the bridge and shows its notice on the login form', async () => {
    let current: WebChatSnapshot = online;
    const api: Api = { snapshot: async () => current, action: async (a) => { if (a.type === 'signOut') current = SIGNED_OUT; return current; } };
    const auth = anonymous({ session: async () => ({ user: ALICE, notice: null }), logout: async () => ({ notice: SIGNED_OUT_LOCALLY }) });
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={auth} pollMs={60_000} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect((await screen.findByRole('status')).textContent).toBe(SIGNED_OUT_LOCALLY);
  });

  it('a session the account service ended drops the cookie and shows why', async () => {
    const calls: string[] = [];
    let current: WebChatSnapshot = online;
    const api: Api = { snapshot: async () => current, action: async () => current };
    const auth = anonymous({ session: async () => ({ user: ALICE, notice: null }), logout: async () => { calls.push('logout'); return { notice: null }; } });
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={auth} pollMs={20} />);
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    current = { ...SIGNED_OUT, notice: SESSION_ENDED };
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe(SESSION_ENDED);
    expect(calls).toEqual(['logout']);
  });

  it('preserves the draft and request key when a send response is lost', async () => {
    const sends: Extract<WebAction, { type: 'send' }>[] = [];
    const api: Api = {
      snapshot: async () => online,
      action: async (action) => {
        if (action.type === 'send') {
          sends.push(action);
          if (sends.length === 1) throw new Error('Bridge unavailable.');
        }
        return online;
      },
    };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }) })} pollMs={60_000} />);
    await openConversation();
    const input = await screen.findByLabelText('Message', { exact: true });
    fireEvent.change(input, { target: { value: 'ping' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    expect((input as HTMLTextAreaElement).value).toBe('ping');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
    expect(sends).toHaveLength(2);
    expect(sends[0]?.clientMsgId).toBe('5001');
    expect(sends[1]?.clientMsgId).toBe('5001');
  });

  it('shows a bridge outage instead of a stale Online status', async () => {
    const api: Api = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous()} pollMs={60_000} />);
    const alert = await screen.findByRole('alert');
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('bridge_unavailable');
    expect(alert.closest('form.chat-signin')).not.toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('shows a bridge outage as a single shell alert while the session is still being restored', async () => {
    const api: Api = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    const auth = anonymous({ session: () => new Promise(() => {}) });
    const { container } = render(<WebChat createDirectory={noDirectory} access={access(api)} auth={auth} pollMs={60_000} />);
    const alert = await screen.findByRole('alert');
    expect(container.querySelector('.chat-login')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(alert.closest('form')).toBeNull();
  });

  const withDevice = (device: string | null): WebChatSnapshot => ({ ...online, device });
  // The tag and the device are in the account popover on the rail.
  const openAccount = () => fireEvent.click(screen.getByRole('button', { name: /^Account: / }));
  const restoredAlice = () => anonymous({ session: async () => ({ user: ALICE, notice: null }) });

  it('shows the Browser tag and the device from the snapshot', async () => {
    const api: Api = { snapshot: async () => withDevice('web-device-1'), action: async () => withDevice('web-device-1') };
    const { container } = render(<WebChat createDirectory={noDirectory} access={access(api)} auth={restoredAlice()} pollMs={60_000} />);
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    openAccount();
    const tag = container.querySelector('.platform-tag')!;
    expect(tag.textContent).toBe('Browser');
    expect(tag.getAttribute('title')).toBe('web-device-1');
    expect(container.querySelector('.app-account-device')!.textContent).toBe('web-device-1');
  });

  it('shows the tag only before the snapshot has a device', async () => {
    const api: Api = { snapshot: async () => withDevice(null), action: async () => withDevice(null) };
    const { container } = render(<WebChat createDirectory={noDirectory} access={access(api)} auth={restoredAlice()} pollMs={60_000} />);
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    openAccount();
    expect(container.querySelector('.platform-tag')!.textContent).toBe('Browser');
    expect(container.querySelector('.platform-tag')!.hasAttribute('title')).toBe(false);
    expect(container.querySelector('.app-account-device')).toBeNull();
  });

  it('updates the tag title when a later snapshot supplies the device', async () => {
    let current = withDevice(null);
    const api: Api = { snapshot: async () => current, action: async () => current };
    const { container } = render(<WebChat createDirectory={noDirectory} access={access(api)} auth={restoredAlice()} pollMs={20} />);
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    openAccount();
    expect(container.querySelector('.platform-tag')!.hasAttribute('title')).toBe(false);
    current = withDevice('web-device-2');
    await waitFor(() => expect(container.querySelector('.platform-tag')!.getAttribute('title')).toBe('web-device-2'));
  });

  it('keeps web-status state bridge_unavailable with a bad tone when the bridge is down', async () => {
    const api: Api = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous()} pollMs={60_000} />);
    await screen.findByRole('alert');
    const status = screen.getByTestId('web-status');
    expect(status.getAttribute('data-state')).toBe('bridge_unavailable');
    expect(status.querySelector('.status-dot')!.getAttribute('data-tone')).toBe('bad');
  });

  it('ignores a stale poll that finishes after sign-in', async () => {
    let resolve: (snapshot: WebChatSnapshot) => void = () => {};
    const api: Api = { snapshot: () => new Promise((r) => { resolve = r; }), action: async () => online };
    render(<WebChat createDirectory={noDirectory} access={access(api)} auth={anonymous()} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    typeCredentials('alice', 'pw');
    await screen.findByRole('button', { name: /Conversation 1\b/ });
    resolve(SIGNED_OUT);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy());
  });

  describe('conversation list, New chat and selection', () => {
    const titled = [
      { convId: 1, kind: 'direct' as const, title: 'Bob Tran', peer: 'bob', memberCount: 2 },
      { convId: 5, kind: 'group' as const, title: 'Weekend hike', peer: null, memberCount: 4 },
    ];
    const restored = () => anonymous({ session: async () => ({ user: ALICE, notice: null }) });
    const list = () => within(screen.getByRole('navigation', { name: 'Conversations' }));
    const staticApi = (snapshot: WebChatSnapshot = online): Api => ({ snapshot: async () => snapshot, action: async () => snapshot });

    it('the first screen shows "Start a conversation" with nothing selected', async () => {
      const { container } = render(<WebChat createDirectory={noDirectory} access={access(staticApi())} auth={restored()} pollMs={60_000} />);
      await screen.findByRole('button', { name: /Conversation 1\b/ });
      expect(screen.getByRole('heading', { name: 'Start a conversation' })).toBeTruthy();
      expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('list');
      expect(list().getByRole('button', { name: /Conversation 1\b/ }).getAttribute('aria-current')).toBeNull();
      expect(screen.queryByRole('log', { name: 'Messages' })).toBeNull();
    });

    it('lists directory titles and last-message previews', async () => {
      render(<WebChat createDirectory={() => stub({ conversations: async () => ok({ items: titled }) })} access={access(staticApi())} auth={restored()} pollMs={60_000} />);
      const bob = await screen.findByRole('button', { name: /Bob Tran/ });
      expect(within(bob).getByText(online.messages[0]!.body)).toBeTruthy();
      expect(list().queryByText('Conversation 1')).toBeNull();
      const rows = list().getAllByRole('listitem');
      expect(rows.find((r) => within(r).queryByText('Weekend hike'))?.getAttribute('data-kind')).toBe('group');
    });

    it('a directory-only chat appears and is selectable', async () => {
      const { container } = render(<WebChat createDirectory={() => stub({ conversations: async () => ok({ items: titled }) })} access={access(staticApi())} auth={restored()} pollMs={20} />);
      fireEvent.click(await screen.findByRole('button', { name: /Weekend hike/ }));
      await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('thread'));
      const thread = within(screen.getByRole('region', { name: 'Conversation' }));
      expect(thread.getByRole('heading', { name: 'Weekend hike' })).toBeTruthy();
      expect(thread.getByText('4 members')).toBeTruthy();
      // Still selected after several polls that do not list it.
      await new Promise((r) => setTimeout(r, 120));
      expect(list().getByRole('button', { name: /Weekend hike/ }).getAttribute('aria-current')).toBe('true');
    });

    it('a direct chat says so in the thread header and Back returns to the list', async () => {
      const { container } = render(<WebChat createDirectory={() => stub({ conversations: async () => ok({ items: titled }) })} access={access(staticApi())} auth={restored()} pollMs={60_000} />);
      fireEvent.click(await screen.findByRole('button', { name: /Bob Tran/ }));
      const thread = within(await screen.findByRole('region', { name: 'Conversation' }));
      expect(thread.getByRole('heading', { name: 'Bob Tran' })).toBeTruthy();
      expect(thread.getByText('Direct message')).toBeTruthy();
      fireEvent.click(thread.getByRole('button', { name: 'Back to conversations' }));
      await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('list'));
    });

    it('names senders in a group thread but not in a direct one', async () => {
      const both: WebChatSnapshot = {
        ...online, conversations: [1, 5],
        messages: [
          { key: '1:1', convId: 1, seq: 1, sender: 'bob', body: 'hi alice', ts: Date.now(), state: 'sent', attachment: null },
          { key: '5:1', convId: 5, seq: 1, sender: 'carol', body: 'hike on sunday', ts: Date.now(), state: 'sent', attachment: null },
        ],
      };
      render(<WebChat createDirectory={() => stub({ conversations: async () => ok({ items: titled }) })} access={access(staticApi(both))} auth={restored()} pollMs={60_000} />);
      const names = () => Array.from(document.querySelectorAll('.chat-messages .chat-sender:not(.sr-only)')).map((n) => n.textContent);
      fireEvent.click(await screen.findByRole('button', { name: /Bob Tran/ }));
      await within(await screen.findByRole('log', { name: 'Messages' })).findByText('hi alice');
      expect(names()).toEqual([]);
      fireEvent.click(list().getByRole('button', { name: /Weekend hike/ }));
      await within(screen.getByRole('log', { name: 'Messages' })).findByText('hike on sunday');
      expect(names()).toEqual(['carol']);
    });

    it('New chat opens the dialog, creates a chat and selects it, and a send goes into it', async () => {
      const sent: { action: WebAction; convId: number | undefined }[] = [];
      const api: Api = { snapshot: async () => online, action: async (action, convId) => { sent.push({ action, convId }); return online; } };
      let made = false;
      const directory = stub({
        conversations: async () => ok({ items: made ? [{ convId: 7, kind: 'direct' as const, title: 'Priya Shah', peer: 'priya', memberCount: 2 }] : [] }),
        searchUsers: async () => ok({ users: [{ id: 'priya', displayName: 'Priya Shah' }], total: 1 }),
        createConversation: async () => { made = true; return ok({ convId: 7, kind: 'direct' as const, title: null, created: true }); },
      });
      const { container } = render(<WebChat createDirectory={() => directory} access={access(api)} auth={restored()} pollMs={20} />);
      fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
      const dialog = screen.getByRole('dialog', { name: 'New conversation' });
      fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Find people' }), { target: { value: 'pr' } });
      fireEvent.click(await within(dialog).findByRole('button', { name: /Priya Shah/ }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('thread'));
      // A brand-new chat the worker has not heard of stays selected across polls, and shows under its name.
      await new Promise((r) => setTimeout(r, 120));
      expect(await screen.findByRole('button', { name: /Priya Shah/ })).toBeTruthy();
      expect(list().getByRole('button', { name: /Priya Shah/ }).getAttribute('aria-current')).toBe('true');
      expect(screen.getByText('No messages yet. Say hello!')).toBeTruthy();
      fireEvent.change(screen.getByLabelText('Message', { exact: true }), { target: { value: 'hello priya' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(sent.filter((s) => s.action.type === 'send')).toHaveLength(1));
      expect(sent.find((s) => s.action.type === 'send')).toMatchObject({ action: { type: 'send', convId: 7, body: 'hello priya' }, convId: 7 });
    });

    it('a chat the directory stops listing is deselected, not kept as a ghost', async () => {
      let state = online;
      let items = titled;
      const api: Api = { snapshot: async () => state, action: async () => state };
      const { container } = render(<WebChat createDirectory={() => stub({ conversations: async () => ok({ items }) })} access={access(api)} auth={restored()} pollMs={20} />);
      fireEvent.click(await screen.findByRole('button', { name: /Weekend hike/ }));
      await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('thread'));
      // The directory drops it and the chat comes back online, which reloads the titles.
      items = [titled[0]!];
      state = { ...online, state: 'offline' };
      await new Promise((r) => setTimeout(r, 60));
      state = online;
      await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('list'));
      expect(list().queryByRole('button', { name: /Weekend hike/ })).toBeNull();
    });

    describe('message search', () => {
      const searchable: WebChatSnapshot = {
        ...online,
        conversations: [1, 2],
        messages: [
          ...online.messages,
          { key: '2:1', convId: 2, seq: 1, sender: 'priya', body: 'Học tiếng Việt mỗi ngày', ts: 2, state: 'sent', attachment: null },
        ],
      };
      const box = () => screen.findByRole('searchbox', { name: 'Search messages' });

      it('typing in Search messages shows hits and choosing one opens its conversation', async () => {
        const { container } = render(<WebChat createDirectory={noDirectory} access={access(staticApi(searchable))} auth={restored()} pollMs={60_000} />);
        fireEvent.change(await box(), { target: { value: 'TIENG viet' } });
        const hit = await list().findByRole('button', { name: /priya/ });
        expect(within(hit).getByText('Học tiếng Việt mỗi ngày')).toBeTruthy();
        expect(list().queryByRole('button', { name: /Conversation 1\b/ })).toBeNull();
        fireEvent.click(hit);
        await waitFor(() => expect(container.querySelector<HTMLElement>('.chat-layout')!.dataset.pane).toBe('thread'));
        expect(within(screen.getByRole('log', { name: 'Messages' })).getByText('Học tiếng Việt mỗi ngày')).toBeTruthy();
      });

      it('a miss shows "No loaded message matches."', async () => {
        render(<WebChat createDirectory={noDirectory} access={access(staticApi(searchable))} auth={restored()} pollMs={60_000} />);
        fireEvent.change(await box(), { target: { value: 'zebra' } });
        expect(await list().findByText('No loaded message matches.')).toBeTruthy();
      });

      it('clearing the box restores the list', async () => {
        render(<WebChat createDirectory={noDirectory} access={access(staticApi(searchable))} auth={restored()} pollMs={60_000} />);
        const input = await box();
        fireEvent.change(input, { target: { value: 'pong' } });
        await list().findByRole('button', { name: /bob/ });
        expect(list().queryByRole('button', { name: /Conversation 2\b/ })).toBeNull();
        fireEvent.change(input, { target: { value: '' } });
        expect(await list().findByRole('button', { name: /Conversation 2\b/ })).toBeTruthy();
        expect(list().getByRole('button', { name: /Conversation 1\b/ })).toBeTruthy();
      });

      it('a whitespace-only query keeps the list', async () => {
        render(<WebChat createDirectory={noDirectory} access={access(staticApi(searchable))} auth={restored()} pollMs={60_000} />);
        fireEvent.change(await box(), { target: { value: '   ' } });
        expect(await list().findByRole('button', { name: /Conversation 2\b/ })).toBeTruthy();
      });
    });

    it('session_ended from the directory signs the page out and says why', async () => {
      let current: WebChatSnapshot = online;
      const logout = vi.fn(async () => ({ notice: null }));
      const api: Api = { snapshot: async () => current, action: async (a) => { if (a.type === 'signOut') current = SIGNED_OUT; return current; } };
      const directory = (onSessionEnded: () => void) => stub({ conversations: async () => { onSessionEnded(); return fail('E_CHAT_NOT_CONFIGURED'); } });
      render(<WebChat createDirectory={directory} access={access(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }), logout })} pollMs={20} />);
      await screen.findByLabelText('Account name');
      expect(screen.getByRole('status').textContent).toBe(SESSION_ENDED);
      expect(logout).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/not responding/)).toBeNull();
    });
  });
});

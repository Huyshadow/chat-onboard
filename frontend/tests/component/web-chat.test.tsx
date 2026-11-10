import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WebChat } from '../../src/renderer/web/WebChat';
import type { WebChatApi } from '../../src/renderer/features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebAuthApi } from '../../src/renderer/features/chat/adapters/web/auth-api';
import { INVALID_CREDENTIALS, SESSION_ENDED, SIGNED_OUT_LOCALLY } from '../../src/shared/domain/auth-copy';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);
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
  it('signs in, selects conversation 1, renders peer text safely and signs out', async () => {
    let current = SIGNED_OUT;
    const api: WebChatApi = {
      snapshot: async () => current,
      action: async (action) => {
        current = action.type === 'configure' ? online : SIGNED_OUT;
        return current;
      },
    };
    const logins: [string, string][] = [];
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous({ login: async (l, p) => { logins.push([l, p]); return ALICE; } })} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    expect(screen.queryByLabelText('Server')).toBeNull();
    typeCredentials('alice', 'pw');
    await screen.findByText(online.messages[0]!.body);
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
    const api: WebChatApi = { snapshot: async () => (configured.length ? online : SIGNED_OUT), action: async (a) => { configured.push(a); return online; } };
    const auth = anonymous({ session: () => new Promise((r) => { answer = r; }) });
    render(<WebChat access={createBrowserChatAccess(api)} auth={auth} pollMs={60_000} />);
    expect(screen.getByRole('status').textContent).toContain('Restoring your session…');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    answer({ user: ALICE, notice: null });
    await screen.findByText(online.messages[0]!.body);
    expect(configured).toEqual([{ type: 'configure', user: 'alice' }]);
    // The shell shows the name in the header and again in the status reading for screen readers.
    expect(document.querySelector('.chat-header-name')!.textContent).toBe('Alice');
  });

  it('never flashes the login form at a restored session while the chat opens', async () => {
    let snapshot: WebChatSnapshot = SIGNED_OUT;
    const api: WebChatApi = { snapshot: async () => snapshot, action: async () => snapshot };
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }) })} pollMs={20} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Opening chat…'));
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    snapshot = online;
    await screen.findByText(online.messages[0]!.body);
  });

  it('keeps asking, and says so, when the bridge cannot be reached', async () => {
    const auth = anonymous({ session: async () => { throw new Error('down'); } });
    render(<WebChat access={createBrowserChatAccess({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Reconnecting…'));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('shows the reason a restored session ended on the login form', async () => {
    const auth = anonymous({ session: async () => ({ user: null, notice: SESSION_ENDED }) });
    render(<WebChat access={createBrowserChatAccess({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe(SESSION_ENDED);
  });

  it('shows the login error and stays on the form after a wrong password', async () => {
    const auth = anonymous({ login: async () => { throw new Error(INVALID_CREDENTIALS); } });
    render(<WebChat access={createBrowserChatAccess({ snapshot: async () => SIGNED_OUT, action: async () => SIGNED_OUT })} auth={auth} pollMs={60_000} />);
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
    const api: WebChatApi = { snapshot: async () => current, action: async (a) => { if (a.type === 'signOut') current = SIGNED_OUT; return current; } };
    const auth = anonymous({ session: async () => ({ user: ALICE, notice: null }), logout: async () => ({ notice: SIGNED_OUT_LOCALLY }) });
    render(<WebChat access={createBrowserChatAccess(api)} auth={auth} pollMs={60_000} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect((await screen.findByRole('status')).textContent).toBe(SIGNED_OUT_LOCALLY);
  });

  it('a session the account service ended drops the cookie and shows why', async () => {
    const calls: string[] = [];
    let current: WebChatSnapshot = online;
    const api: WebChatApi = { snapshot: async () => current, action: async () => current };
    const auth = anonymous({ session: async () => ({ user: ALICE, notice: null }), logout: async () => { calls.push('logout'); return { notice: null }; } });
    render(<WebChat access={createBrowserChatAccess(api)} auth={auth} pollMs={20} />);
    await screen.findByText(online.messages[0]!.body);
    current = { ...SIGNED_OUT, notice: SESSION_ENDED };
    await screen.findByLabelText('Account name');
    expect(screen.getByRole('status').textContent).toBe(SESSION_ENDED);
    expect(calls).toEqual(['logout']);
  });

  it('preserves the draft and request key when a send response is lost', async () => {
    const sends: Extract<WebAction, { type: 'send' }>[] = [];
    const api: WebChatApi = {
      snapshot: async () => online,
      action: async (action) => {
        if (action.type === 'send') {
          sends.push(action);
          if (sends.length === 1) throw new Error('Bridge unavailable.');
        }
        return online;
      },
    };
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous({ session: async () => ({ user: ALICE, notice: null }) })} pollMs={60_000} />);
    const input = await screen.findByLabelText('Message', { exact: true });
    fireEvent.change(input, { target: { value: 'ping' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    expect((input as HTMLTextAreaElement).value).toBe('ping');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
    expect(sends).toHaveLength(2);
    expect(sends[0]?.requestKey).toBe(sends[1]?.requestKey);
  });

  it('shows a bridge outage instead of a stale Online status', async () => {
    const api: WebChatApi = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous()} pollMs={60_000} />);
    const alert = await screen.findByRole('alert');
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('bridge_unavailable');
    expect(alert.closest('form.chat-signin')).not.toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('shows a bridge outage as a single shell alert while the session is still being restored', async () => {
    const api: WebChatApi = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    const auth = anonymous({ session: () => new Promise(() => {}) });
    const { container } = render(<WebChat access={createBrowserChatAccess(api)} auth={auth} pollMs={60_000} />);
    const alert = await screen.findByRole('alert');
    expect(container.querySelector('.chat-login')).toBeNull();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(alert.closest('form')).toBeNull();
  });

  const withDevice = (device: string | null): WebChatSnapshot => ({ ...online, device });
  const restoredAlice = () => anonymous({ session: async () => ({ user: ALICE, notice: null }) });

  it('shows the Browser tag and the device from the snapshot', async () => {
    const api: WebChatApi = { snapshot: async () => withDevice('web-device-1'), action: async () => withDevice('web-device-1') };
    const { container } = render(<WebChat access={createBrowserChatAccess(api)} auth={restoredAlice()} pollMs={60_000} />);
    await screen.findByText(online.messages[0]!.body);
    const tag = container.querySelector('.platform-tag')!;
    expect(tag.textContent).toBe('Browser');
    expect(tag.getAttribute('title')).toBe('web-device-1');
    expect(container.querySelector('.chat-header-device')!.textContent).toBe('web-device-1');
  });

  it('shows the tag only before the snapshot has a device', async () => {
    const api: WebChatApi = { snapshot: async () => withDevice(null), action: async () => withDevice(null) };
    const { container } = render(<WebChat access={createBrowserChatAccess(api)} auth={restoredAlice()} pollMs={60_000} />);
    await screen.findByText(online.messages[0]!.body);
    expect(container.querySelector('.platform-tag')!.textContent).toBe('Browser');
    expect(container.querySelector('.platform-tag')!.hasAttribute('title')).toBe(false);
    expect(container.querySelector('.chat-header-device')).toBeNull();
  });

  it('updates the tag title when a later snapshot supplies the device', async () => {
    let current = withDevice(null);
    const api: WebChatApi = { snapshot: async () => current, action: async () => current };
    const { container } = render(<WebChat access={createBrowserChatAccess(api)} auth={restoredAlice()} pollMs={20} />);
    await screen.findByText(online.messages[0]!.body);
    expect(container.querySelector('.platform-tag')!.hasAttribute('title')).toBe(false);
    current = withDevice('web-device-2');
    await waitFor(() => expect(container.querySelector('.platform-tag')!.getAttribute('title')).toBe('web-device-2'));
  });

  it('keeps web-status state bridge_unavailable with a bad tone when the bridge is down', async () => {
    const api: WebChatApi = { snapshot: async () => { throw new Error('Bridge unavailable.'); }, action: async () => online };
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous()} pollMs={60_000} />);
    await screen.findByRole('alert');
    const status = screen.getByTestId('web-status');
    expect(status.getAttribute('data-state')).toBe('bridge_unavailable');
    expect(status.querySelector('.status-dot')!.getAttribute('data-tone')).toBe('bad');
  });

  it('ignores a stale poll that finishes after sign-in', async () => {
    let resolve: (snapshot: WebChatSnapshot) => void = () => {};
    const api: WebChatApi = { snapshot: () => new Promise((r) => { resolve = r; }), action: async () => online };
    render(<WebChat access={createBrowserChatAccess(api)} auth={anonymous()} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    typeCredentials('alice', 'pw');
    await screen.findByText(online.messages[0]!.body);
    resolve(SIGNED_OUT);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy());
  });
});

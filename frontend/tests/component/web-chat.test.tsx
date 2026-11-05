import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WebChat } from '../../src/renderer/web/WebChat';
import type { WebChatApi } from '../../src/renderer/features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import { SIGNED_OUT, type WebAction, type WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);
const online: WebChatSnapshot = {
  state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1],
  messages: [{ key: '1:1', convId: 1, seq: 1, sender: 'bob', body: '<img src=x onerror=alert(1)> pong', ts: 1, state: 'sent', attachment: null }],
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
    render(<WebChat access={createBrowserChatAccess(api)} pollMs={60_000} />);
    await screen.findByRole('button', { name: 'Sign in' });
    const name = screen.getByLabelText('Name', { exact: true }) as HTMLInputElement;
    expect(name.value).toBe('');
    fireEvent.change(name, { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByText(online.messages[0]!.body);
    expect(document.querySelector('.chat-messages img')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Conversations' })).toBeTruthy();
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('online');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('button', { name: 'Sign in' });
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
    render(<WebChat access={createBrowserChatAccess(api)} pollMs={60_000} />);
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
    render(<WebChat access={createBrowserChatAccess(api)} pollMs={60_000} />);
    await screen.findByRole('alert');
    expect(screen.getByTestId('web-status').getAttribute('data-state')).toBe('bridge_unavailable');
  });

  it('ignores a stale poll that finishes after sign-in', async () => {
    let resolve: (snapshot: WebChatSnapshot) => void = () => {};
    const api: WebChatApi = { snapshot: () => new Promise((r) => { resolve = r; }), action: async () => online };
    render(<WebChat access={createBrowserChatAccess(api)} pollMs={60_000} />);
    fireEvent.change(screen.getByLabelText('Name', { exact: true }), { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByText(online.messages[0]!.body);
    resolve(SIGNED_OUT);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy());
  });
});

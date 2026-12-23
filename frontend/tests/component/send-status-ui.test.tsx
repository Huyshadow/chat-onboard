import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from '../../src/renderer/features/chat/presentation/thread/messages/MessageList';
import { NetworkBanner } from '../../src/renderer/features/chat/presentation/thread/status/NetworkBanner';
import { Toasts } from '../../src/renderer/features/chat/presentation/thread/status/Toasts';
import { TOAST_MS, useToasts } from '../../src/renderer/features/chat/presentation/thread/status/useToasts';
import type { ThreadMessage } from '../../src/renderer/features/chat/presentation/thread/messages/thread-message';
import { WebChat } from '../../src/renderer/web/WebChat';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebChatApi } from '../../src/renderer/features/chat/ports/web-chat-api';
import type { WebAuthApi } from '../../src/renderer/features/chat/ports/web-auth';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory/directory-port';
import type { ChatViewEngineEvent, ChatViewMessage } from '../../src/shared/domain/chat-view';
import type { WebChatSnapshot } from '../../src/shared/web-chat';
import { fakeDesktop, ok } from '../helpers/fake-desktop';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/shell/ChatPanel';
import { OFFLINE_SHOW_MS } from '../../src/renderer/features/chat/presentation/conversations/useFirstCatchUp';
import { api as desktopApi, composer, desktopAccess, flush, msg, ONLINE, openConversation, page, rows, signedIn } from './chat-fixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const mine = (key: string, state: ThreadMessage['state'], over: Partial<ThreadMessage> = {}): ThreadMessage => ({
  key, clientMsgId: key, mine: true, sender: 'bob', body: key, ts: 0, state, attachment: null, ...over,
});

describe('🕒 Sending… and failed (tap to retry)', () => {
  it('a pending bubble shows 🕒 Sending… beside it, outside the bubble', () => {
    const { container } = render(<MessageList messages={[mine('p', 'pending')]} actions={{ retry: vi.fn() }} showSenders />);
    const tick = container.querySelector<HTMLElement>('.chat-tick')!;
    expect(tick.dataset.tick).toBe('Sending');
    expect(tick.textContent).toBe('Sending…');
    expect(tick.title).toBe('Sending…');
    expect(tick.querySelector('.chat-tick-clock')).not.toBeNull();
    expect(container.querySelector('.chat-bubble')!.textContent).not.toContain('sending');
  });

  it('an uploading attachment is 🕒 too', () => {
    const { container } = render(<MessageList messages={[mine('u', 'uploading')]} actions={{ retry: vi.fn() }} showSenders />);
    expect(container.querySelector('.chat-tick')!.textContent).toBe('Sending…');
  });

  it('a sent bubble is not 🕒, and a failed one has no tick', () => {
    const { container } = render(<MessageList messages={[mine('s', 'sent', { seq: 1 }), mine('f', 'failed')]} actions={{ retry: vi.fn() }} showSenders />);
    const ticks = [...container.querySelectorAll<HTMLElement>('.chat-tick')];
    expect(ticks.map((t) => t.textContent)).not.toContain('Sending…');
    expect(ticks[1]!.textContent).toBe('');
  });

  it('a failed bubble shows "Failed · tap to retry" as a keyboard-reachable button and calls retry(id)', () => {
    const retry = vi.fn();
    render(<MessageList messages={[mine('k1', 'failed')]} actions={{ retry }} showSenders />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Failed · tap to retry' });
    expect(button.tagName).toBe('BUTTON');
    expect(button.tabIndex).toBeGreaterThanOrEqual(0);
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledWith('k1');
  });
});

describe('NetworkBanner', () => {
  it('shows Storage full', () => {
    render(<NetworkBanner banner="storage_full" />);
    const banner = screen.getByRole('status');
    expect(banner.textContent).toBe('Storage full');
    expect(banner.getAttribute('data-banner')).toBe('storage_full');
  });

  it('says nothing without a banner', () => {
    const { container } = render(<NetworkBanner banner={null} />);
    expect(container.textContent).toBe('');
  });
});

describe('toasts', () => {
  function Harness({ shown }: { shown: number }) {
    const { toasts, show } = useToasts();
    return (
      <>
        <button onClick={() => show({ kind: 'too_fast', convId: 1 })}>one</button>
        <button onClick={() => show({ kind: 'rate_limited', convId: 1, retryAfterMs: 5_000 })}>again</button>
        <button onClick={() => show({ kind: 'too_fast', convId: 2 })}>other</button>
        <Toasts toasts={toasts} convId={shown} />
      </>
    );
  }
  beforeEach(() => vi.useFakeTimers());

  it('the toast auto-hides after 4 s', () => {
    expect(TOAST_MS).toBe(4_000);
    render(<Harness shown={1} />);
    fireEvent.click(screen.getByText('one'));
    expect(screen.getByRole('alert').textContent).toContain('Slow down');
    act(() => { vi.advanceTimersByTime(TOAST_MS - 1); });
    expect(screen.queryByRole('alert')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('one per chat at a time: a new toast replaces the old and restarts the 4 s', () => {
    render(<Harness shown={1} />);
    fireEvent.click(screen.getByText('one'));
    act(() => { vi.advanceTimersByTime(3_000); });
    fireEvent.click(screen.getByText('again'));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').getAttribute('data-kind')).toBe('rate_limited');
    act(() => { vi.advanceTimersByTime(3_999); });
    expect(screen.queryAllByRole('alert')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a chat shows only its own toast', () => {
    render(<Harness shown={1} />);
    fireEvent.click(screen.getByText('other'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

/** A start that stays offline shows the stored list after OFFLINE_SHOW_MS (no getDifference to wait for). */
const OFFLINE_WAIT = OFFLINE_SHOW_MS + 1000;

describe('desktop: the chat panel', () => {
  beforeEach(() => fakeDesktop.reset());

  it('offline with 3 pending: each bubble is 🕒, nothing is failed and there is no banner on the composer', async () => {
    signedIn();
    desktopApi.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'offline' }));
    desktopApi.chat.messages.mockResolvedValue(page([msg(1), ...[1, 2, 3].map((n) => msg(0, { seq: null, clientMsgId: `p${n}`, sender: 'bob', mine: true, state: 'pending', body: `typed ${n}` }))]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1, OFFLINE_WAIT);
    const mineRows = () => rows().filter((r) => r.getAttribute('data-mine') === 'true');
    expect(mineRows()).toHaveLength(3);
    for (const row of mineRows()) expect(row.querySelector('.chat-tick')!.textContent).toBe('Sending…');
    expect(screen.queryByTestId('network-banner')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Failed · tap to retry' })).toBeNull();
    act(() => fakeDesktop.emit('chatStatus', ONLINE));
    await waitFor(() => mineRows().forEach((row) => expect(row.querySelector('.chat-tick')!.textContent).not.toBe('')));
  });

  it('offline with nothing pending shows no banner either', async () => {
    signedIn();
    desktopApi.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'offline' }));
    desktopApi.chat.messages.mockResolvedValue(page([msg(1)]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1, OFFLINE_WAIT);
    expect(screen.queryByTestId('network-banner')).toBeNull();
  });

  it('RATE_LIMITED on this chat: 🕒 stays and a toast shows only when retry_after is 3 s or more (R3)', async () => {
    signedIn();
    desktopApi.chat.messages.mockResolvedValue(page([msg(0, { seq: null, clientMsgId: 'p1', sender: 'bob', mine: true, state: 'pending', body: 'typed' })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const limited = (retryAfterMs: number) => ({ ...ONLINE, sends: [{ convId: 1, pending: 1, sendState: 'rate_limited' as const, retryAfterMs }] });
    act(() => fakeDesktop.emit('chatStatus', limited(1_000)));
    expect(screen.queryByTestId('chat-toast')).toBeNull();
    expect(rows()[0]!.querySelector('.chat-tick')!.textContent).toBe('Sending…');
    act(() => fakeDesktop.emit('chatStatus', ONLINE));
    act(() => fakeDesktop.emit('chatStatus', limited(5_000)));
    const limitedToast = (await screen.findByTestId('chat-toast')).textContent;
    expect(limitedToast).toContain('Sending too fast');
    expect(limitedToast).toContain('You can send again in 5 s.');
    // Another chat's limit is not this chat's toast.
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, sends: [{ convId: 2, pending: 1, sendState: 'rate_limited' as const, retryAfterMs: 9_000 }] }));
    expect(screen.getAllByTestId('chat-toast')).toHaveLength(1);
  });

  it('the 51st send shows the "Slow down" toast, no bubble, and the text stays in the composer', async () => {
    signedIn();
    desktopApi.chat.status.mockResolvedValue(ok({ ...ONLINE, sends: [{ convId: 1, pending: 50, sendState: 'waiting_network' }] }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    fireEvent.change(composer(), { target: { value: 'one too many' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect((await screen.findByTestId('chat-toast')).textContent).toContain('Slow down');
    expect(composer().value).toBe('one too many');
    expect(desktopApi.chat.send).not.toHaveBeenCalled();
    await flush();
    expect(rows()).toHaveLength(0);
    desktopApi.chat.status.mockResolvedValue(ok(ONLINE));
  });
});

describe('web: the chat page', () => {
  const directory: DirectoryPort = {
    conversations: async () => ok({ items: [] }),
    searchUsers: async () => ok({ users: [], total: 0 }),
    createConversation: async () => ({ ok: false as const, error: { code: 'E_CHAT_UNAVAILABLE' } }),
    presence: async () => ({ ok: false as const, error: { code: 'E_CHAT_UNAVAILABLE' } }),
  };
  const auth: WebAuthApi = { session: async () => ({ user: { id: 'alice', displayName: 'Alice' }, notice: null }), login: async () => ({ id: 'alice', displayName: 'Alice' }), logout: async () => ({ notice: null }) };
  const pendingRow = (key: string): ChatViewMessage => ({ key, convId: 1, seq: null, sender: 'alice', body: key, ts: 2, state: 'pending', attachment: null });
  const snapshotOf = (state: WebChatSnapshot['state'], messages: ChatViewMessage[]): WebChatSnapshot => ({ state, user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1], messages });

  function mount(state: WebChatSnapshot['state'], messages: ChatViewMessage[]) {
    let hear: ((e: ChatViewEngineEvent) => void) | undefined;
    let current = snapshotOf(state, messages);
    const webApi: WebChatApi = {
      snapshot: async () => current,
      action: async () => current,
      loaded: () => current.messages,
      onProgress: () => () => undefined,
      onEngine: (cb) => { hear = cb; cb({ type: 'ready', last: 0, serverOffset: 0, unsent: [] }); return () => { hear = undefined; }; },
    };
    render(<WebChat createDirectory={() => directory} access={createBrowserChatAccess(webApi)} auth={auth} pollMs={20} />);
    return { engine: (e: ChatViewEngineEvent) => act(() => hear!(e)), set: (next: WebChatSnapshot) => { current = next; } };
  }

  it('offline with pending rows: 🕒 on each and no banner on the composer', async () => {
    const page = mount('offline', [pendingRow('a'), pendingRow('b')]);
    fireEvent.click(await screen.findByRole('button', { name: /Conversation 1\b/ }, { timeout: OFFLINE_WAIT }));
    await screen.findByRole('log', { name: 'Messages' });
    await waitFor(() => expect(screen.getAllByTestId('chat-message').every((r) => r.querySelector('.chat-tick')!.textContent === 'Sending…')).toBe(true));
    expect(screen.queryByTestId('network-banner')).toBeNull();
    page.set(snapshotOf('online', [pendingRow('a'), pendingRow('b')]));
    await waitFor(() => expect(screen.queryByTestId('network-banner')).toBeNull());
  });

  it('the 51st send shows the "Slow down" toast, and the text stays in the composer', async () => {
    const page = mount('online', []);
    fireEvent.click(await screen.findByRole('button', { name: /Conversation 1\b/ }));
    await screen.findByRole('log', { name: 'Messages' });
    page.engine({ type: 'sendState', convId: 1, pending: 50 });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'one too many' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect((await screen.findByTestId('chat-toast')).textContent).toContain('Slow down');
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('one too many');
    expect(screen.queryAllByTestId('chat-message')).toHaveLength(0);
  });
});

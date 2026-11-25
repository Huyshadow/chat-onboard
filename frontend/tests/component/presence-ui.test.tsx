import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop, ok as desktopOk } from '../helpers/fake-desktop';
import { api, conv, desktopAccess, flush, signedIn } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { ConversationRail } from '../../src/renderer/features/chat/presentation/components/ConversationRail';
import { PresenceLabel } from '../../src/renderer/features/chat/presentation/components/PresenceLabel';
import type { RailRow } from '../../src/renderer/features/chat/presentation/utils/rail-rows';
import { WebChat } from '../../src/renderer/web/WebChat';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebAuthApi } from '../../src/renderer/features/chat/adapters/web/auth-api';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory-port';
import type { WebChatSnapshot } from '../../src/shared/web-chat';

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({ openChatCache: () => Promise.reject(new Error('no IndexedDB')) }));
vi.mock('../../src/renderer/features/chat/adapters/search/search-client', () => ({ createChatSearch: () => ({ search: async () => [], dispose: () => undefined }) }));

afterEach(cleanup);

const row = (convId: number, over: Partial<RailRow> = {}): RailRow => ({ convId, title: `Chat ${convId}`, kind: 'direct', peer: null, preview: null, lastTs: null, unread: 0, ...over });
const noop = () => undefined;
const rail = (rows: RailRow[], presence?: ReadonlyMap<string, boolean>) => (
  <ConversationRail rows={rows} selected={null} onSelect={noop} onNew={noop} creating={false} search={null} {...(presence && { presence })} />
);

describe('PresenceLabel', () => {
  it('says Active now, Offline, or nothing before an answer', () => {
    const { container, rerender } = render(<PresenceLabel online />);
    expect(container.textContent).toContain('Active now');
    rerender(<PresenceLabel online={false} />);
    expect(container.textContent).toContain('Offline');
    expect(container.textContent).not.toContain('Active now');
    rerender(<PresenceLabel online={undefined} />);
    expect(container.textContent).toBe('');
  });
});

describe('the dot in the conversation list', () => {
  it('a direct row shows an Online or Offline dot with an accessible name', () => {
    render(rail([row(1, { peer: 'bob' }), row(2, { peer: 'cy' })], new Map([['bob', true], ['cy', false]])));
    const items = screen.getAllByRole('listitem');
    expect(within(items[0]!).getByRole('img', { name: 'Online' }).getAttribute('data-online')).toBe('true');
    expect(within(items[1]!).getByRole('img', { name: 'Offline' }).getAttribute('data-online')).toBe('false');
  });

  it('a group row has no dot, and neither has a direct row with no answer yet', () => {
    render(rail([row(1, { kind: 'group', peer: null }), row(2, { peer: 'bob' })], new Map([['dee', true]])));
    expect(screen.queryByRole('img', { name: 'Online' })).toBeNull();
    expect(screen.queryByRole('img', { name: 'Offline' })).toBeNull();
  });

  it('draws no dot at all when the platform gives no presence', () => {
    render(rail([row(1, { peer: 'bob' })]));
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('desktop ChatBody', () => {
  const titles = [
    { convId: 3, kind: 'direct' as const, title: 'Bob Tran', peer: 'bob', memberCount: 2 },
    { convId: 5, kind: 'group' as const, title: 'Weekend hike', peer: null, memberCount: 4 },
  ];
  beforeEach(() => {
    fakeDesktop.reset();
    signedIn([conv(3), conv(5)]);
    api.chat.conversationTitles.mockResolvedValue(desktopOk({ items: titles }));
  });

  async function open(name: RegExp) {
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    fireEvent.click(await screen.findByRole('button', { name }));
    return within(await screen.findByRole('region', { name: /Bob Tran|Weekend hike/ }));
  }

  it('shows the dot in the list and Active now in the direct thread header', async () => {
    api.chat.presence.mockResolvedValue(desktopOk({ online: ['bob'] }));
    const thread = await open(/Bob Tran/);
    await waitFor(() => expect(thread.getByText(/Active now/)).toBeTruthy());
    expect(screen.getByRole('img', { name: 'Online' })).toBeTruthy();
    expect(api.chat.presence).toHaveBeenCalledWith({ users: ['bob'] });
  });

  it('shows Offline when the person has no session', async () => {
    api.chat.presence.mockResolvedValue(desktopOk({ online: [] }));
    const thread = await open(/Bob Tran/);
    await waitFor(() => expect(thread.getByText(/Offline/)).toBeTruthy());
    expect(screen.getByRole('img', { name: 'Offline' })).toBeTruthy();
  });

  it('shows nothing before an answer, and nothing when the poll fails', async () => {
    api.chat.presence.mockResolvedValue({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'x', retryable: true } } as never);
    const thread = await open(/Bob Tran/);
    await flush();
    expect(thread.getByText('Direct message')).toBeTruthy();
    expect(thread.queryByText(/Active now|Offline/)).toBeNull();
    expect(screen.queryByRole('img', { name: /Online|Offline/ })).toBeNull();
  });

  it('a group header shows its member count and no presence, and groups are never asked about', async () => {
    api.chat.presence.mockResolvedValue(desktopOk({ online: ['bob'] }));
    const thread = await open(/Weekend hike/);
    await flush();
    expect(thread.getByText('4 members')).toBeTruthy();
    expect(thread.queryByText(/Active now|Offline/)).toBeNull();
    for (const [req] of api.chat.presence.mock.calls) expect(req.users).toEqual(['bob']);
  });
});

describe('browser WebBody', () => {
  const ALICE = { id: 'alice', displayName: 'Alice' };
  const auth: WebAuthApi = { session: async () => ({ user: ALICE, notice: null }), login: async () => ALICE, logout: async () => ({ notice: null }) };
  const snapshot: WebChatSnapshot = { state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1, 5], messages: [] };
  const titles = [
    { convId: 1, kind: 'direct' as const, title: 'Bob Tran', peer: 'bob', memberCount: 2 },
    { convId: 5, kind: 'group' as const, title: 'Weekend hike', peer: null, memberCount: 4 },
  ];
  const directory = (presence: DirectoryPort['presence']): DirectoryPort => ({
    conversations: async () => ({ ok: true, data: { items: titles } }),
    searchUsers: async () => ({ ok: true, data: { users: [], total: 0 } }),
    createConversation: async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }),
    presence,
  });
  const mount = (presence: DirectoryPort['presence']) => {
    const access = createBrowserChatAccess({ snapshot: async () => snapshot, action: async () => snapshot, newId: async () => '1', send: async () => ({ snapshot, clientMsgId: '1' }), loaded: () => [] });
    render(<WebChat createDirectory={() => directory(presence)} access={access} auth={auth} pollMs={60_000} />);
  };
  const failing: DirectoryPort['presence'] = async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });

  it('shows the dot in the list and Active now in the direct thread header', async () => {
    const presence = vi.fn(async () => ({ ok: true as const, data: { online: ['bob'] } }));
    mount(presence);
    fireEvent.click(await screen.findByRole('button', { name: /Bob Tran/ }));
    const thread = within(await screen.findByRole('region', { name: 'Conversation' }));
    await waitFor(() => expect(thread.getByText(/Active now/)).toBeTruthy());
    expect(screen.getByRole('img', { name: 'Online' })).toBeTruthy();
    expect(presence).toHaveBeenCalledWith({ users: ['bob'] });
  });

  it('shows Offline, and nothing before an answer', async () => {
    let answer: (r: { ok: true; data: { online: string[] } }) => void = () => undefined;
    mount(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(await screen.findByRole('button', { name: /Bob Tran/ }));
    const thread = within(await screen.findByRole('region', { name: 'Conversation' }));
    expect(thread.getByText('Direct message')).toBeTruthy();
    expect(thread.queryByText(/Active now|Offline/)).toBeNull();
    answer({ ok: true, data: { online: [] } });
    await waitFor(() => expect(thread.getByText(/Offline/)).toBeTruthy());
  });

  it('a failed poll shows no status', async () => {
    mount(failing);
    fireEvent.click(await screen.findByRole('button', { name: /Bob Tran/ }));
    const thread = within(await screen.findByRole('region', { name: 'Conversation' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(thread.queryByText(/Active now|Offline/)).toBeNull();
    expect(screen.queryByRole('img', { name: /Online|Offline/ })).toBeNull();
  });

  it('a group header shows its member count and no presence', async () => {
    mount(async () => ({ ok: true, data: { online: ['bob'] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Weekend hike/ }));
    const thread = within(await screen.findByRole('region', { name: 'Conversation' }));
    expect(thread.getByText('4 members')).toBeTruthy();
    expect(thread.queryByText(/Active now|Offline/)).toBeNull();
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WebChat } from '../../src/renderer/web/WebChat';
import type { WebChatApi } from '../../src/renderer/features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebAuthApi } from '../../src/renderer/features/chat/adapters/web/auth-api';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory-port';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import type { WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);

const ok = <T,>(data: T) => ({ ok: true as const, data });
const fail = (code: string) => ({ ok: false as const, error: { code } });
const directory: DirectoryPort = {
  conversations: async () => ok({ items: [] }),
  searchUsers: async () => ok({ users: [], total: 0 }),
  createConversation: async () => fail('E_CHAT_UNAVAILABLE'),
  presence: async () => fail('E_CHAT_UNAVAILABLE'),
};
const auth: WebAuthApi = { session: async () => ({ user: { id: 'alice', displayName: 'Alice' }, notice: null }), login: async () => ({ id: 'alice', displayName: 'Alice' }), logout: async () => ({ notice: null }) };
const snapshotOf = (messages: ChatViewMessage[]): WebChatSnapshot => ({ state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1], messages });

describe('browser text send', () => {
  it('the bubble drawn on Send is the same element once the Worker answers with the saved row', async () => {
    let messages: ChatViewMessage[] = [];
    let answer: (() => void) | undefined;
    const api: WebChatApi = {
      snapshot: async () => snapshotOf(messages),
      action: async () => snapshotOf(messages),
      newId: async () => '1700000000001',
      // Only the send waits for the test; sign-in and the rest answer at once.
      send: async (action) => {
        await new Promise<void>((resolve) => { answer = resolve; });
        messages = [{ key: action.clientMsgId, convId: 1, seq: null, sender: 'alice', body: action.body, ts: 2, state: 'pending', attachment: null }];
        return { snapshot: snapshotOf(messages), clientMsgId: action.clientMsgId };
      },
      loaded: () => messages,
      onProgress: () => () => {},
    };
    render(<WebChat createDirectory={() => directory} access={createBrowserChatAccess(api)} auth={auth} pollMs={20} />);
    fireEvent.click(await screen.findByRole('button', { name: /Conversation 1\b/ }));
    await screen.findByRole('log', { name: 'Messages' });

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const rows = () => screen.queryAllByTestId('chat-message').filter((li) => li.textContent?.includes('hi'));
    await waitFor(() => expect(rows()).toHaveLength(1));
    const drawn = rows()[0];

    // Let the answer land and a poll or two follow it.
    await act(async () => {
      answer!();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    // React kept the row: no new element, so nothing blinks or restarts its spinner.
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toBe(drawn);
  });
});

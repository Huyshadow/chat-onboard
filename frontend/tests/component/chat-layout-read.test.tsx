import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatLayout } from '../../src/renderer/web/ChatLayout';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory/directory-port';
import type { ThreadControls } from '../../src/renderer/web/thread/BrowserThread';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import type { WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);

const directory: DirectoryPort = {
  conversations: async () => ({ ok: true, data: { items: [] } }),
  searchUsers: async () => ({ ok: true, data: { users: [], total: 0 } }),
  createConversation: async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }),
  presence: async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }),
};
const controls: ThreadControls = { draft: '', setDraft: () => {}, act: async () => true, send: async () => {}, sendFile: async () => {} };
const msg = (seq: number): ChatViewMessage => ({ key: `1:${seq}`, convId: 1, seq, sender: 'alice', body: `m${seq}`, ts: seq, state: 'sent', attachment: null });

function layout(upTo: number, unread: number, markRead: (convId: number) => void) {
  const messages = Array.from({ length: upTo }, (_, i) => msg(i + 1));
  const snapshot: WebChatSnapshot = { state: 'online', user: 'bob', server: 'localhost:7001', node: 'cs-test', conversations: [1], messages, unread: { 1: unread } };
  return (
    <ChatLayout user="bob" chat={{ snapshot, loaded: messages, selected: 1, busy: false, progress: new Map() }}
      select={() => {}} setDirectoryIds={() => {}} directory={directory} controls={controls} markRead={markRead} />
  );
}

describe('web open conversation read marking', () => {
  it('reads again when new messages arrive though the unread count stays the same', () => {
    const markRead = vi.fn();
    // Read up to 20 while 19 and 20 were unread; 21 and 22 land in the next snapshot: the count is 2 again.
    const { rerender } = render(layout(20, 2, markRead));
    expect(markRead).toHaveBeenCalledTimes(1);
    rerender(layout(22, 2, markRead));
    expect(markRead).toHaveBeenCalledTimes(2);
  });
});

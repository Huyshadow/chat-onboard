// Proposal case 3 (both die): a message only in memory says so on its bubble.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import { BrowserThread } from '../../src/renderer/web/BrowserThread';

afterEach(cleanup);

function renderThread(messages: ChatViewMessage[]) {
  const snapshot: ChatViewSnapshot = { state: 'offline', user: 'alice', server: 's', node: null, conversations: [2], messages };
  render(
    <BrowserThread snapshot={snapshot} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
      busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act: async () => true, send: async () => undefined, sendFile: async () => undefined }}
      onBack={() => undefined} />,
  );
}

const pending = (over: Partial<ChatViewMessage> = {}): ChatViewMessage =>
  ({ key: 'c-1', convId: 2, seq: null, sender: 'alice', body: 'hi', ts: 1_700_000_000_000, state: 'pending', attachment: null, ...over });

describe('a sending message that is not saved on this device', () => {
  it('says so, as well as that it is sending', () => {
    renderThread([pending({ notSaved: true })]);
    expect(screen.getByText(/not saved on this device/i)).toBeTruthy();
    expect(screen.getByText(/sending/i)).toBeTruthy();
  });

  it('a saved one only says sending', () => {
    renderThread([pending()]);
    expect(screen.queryByText(/not saved on this device/i)).toBeNull();
  });
});

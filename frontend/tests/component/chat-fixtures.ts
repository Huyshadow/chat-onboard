import { act, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import type { ChatCache, CachedMessage } from '../../src/renderer/features/chat/adapters/cache/cache-db';
import type { ChatMessage, ChatStatus, Conversation } from '../../src/shared/ipc/channels/chat';
import { createDesktopChatAccess } from '../../src/renderer/features/chat/adapters/desktop/desktop-chat-access';
import { fakeDesktop, ok } from '../helpers/fake-desktop';

export const api = fakeDesktop.api;
const access = createDesktopChatAccess(api);
/** One stable object, as the app has: a new one per render would re-wire every effect that depends on it. */
export const desktopAccess = () => access;

export const ONLINE: ChatStatus = { state: 'online', node: 'cs-1', user: 'bob', device: 'electron-abc', pending: 0 };
export const IDENTITY = 'bob';

export const msg = (seq: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  convId: 1,
  seq,
  clientMsgId: null,
  sender: 'alice',
  body: `m${seq}`,
  ts: seq * 1_000,
  mine: false,
  state: 'sent',
  attachment: null,
  ...over,
});

export const range = (from: number, to: number, over: Partial<ChatMessage> = {}) =>
  Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, over));

export const conv = (convId: number, over: Partial<Conversation> = {}): Conversation => ({
  convId,
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: null,
  lastTs: null,
  ...over,
});

export type FakeCache = ChatCache & { drafts: Map<string, string>; cached: Map<number, CachedMessage[]> };

/** An in-memory stand-in for the IndexedDB cache, so a test controls what the cached paint shows. */
export function createFakeCache(): FakeCache {
  const drafts = new Map<string, string>();
  const cached = new Map<number, CachedMessage[]>();
  return {
    db: null as unknown as IDBDatabase,
    drafts,
    cached,
    putMessages: vi.fn(async () => undefined),
    recent: vi.fn(async (_identity: string, convId: number) => cached.get(convId) ?? []),
    saveDraft: vi.fn(async (identity: string, convId: number, text: string) => {
      if (text === '') drafts.delete(`${identity}:${convId}`);
      else drafts.set(`${identity}:${convId}`, text);
    }),
    loadDraft: vi.fn(async (identity: string, convId: number) => drafts.get(`${identity}:${convId}`) ?? ''),
    clearIdentity: vi.fn(async () => undefined),
    close: vi.fn(),
  };
}

export const toCached = (m: ChatMessage): CachedMessage => ({ identity: IDENTITY, convId: m.convId, seq: m.seq!, sender: m.sender, body: m.body, ts: m.ts, mine: m.mine });

export function signedIn(conversations: Conversation[] = [conv(1)]) {
  api.chat.status.mockResolvedValue(ok(ONLINE));
  api.chat.conversations.mockResolvedValue(ok({ items: conversations }));
  api.chat.messages.mockResolvedValue(ok({ messages: [], hasMore: false }));
  api.chat.markRead.mockResolvedValue(ok({ readSeq: 0 }));
  // The chat process mints a text send's id (a server-clock millisecond) before the bubble is drawn: 9001, 9002, …
  let minted = 9_000;
  api.chat.newId.mockImplementation(async () => ok({ clientMsgId: String(++minted) }));
}

export const page = (messages: ChatMessage[], hasMore = false) => ok({ messages, hasMore });

export const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

export const convList = () => within(screen.getByRole('navigation', { name: 'Conversations' }));
export const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
export const rows = () => screen.queryAllByTestId('chat-message');
export const bodies = () => rows().map((r) => r.querySelector('.chat-body')?.textContent ?? '');

export async function openConversation(convId = 1) {
  await flush();
  const button = await convList().findByRole('button', { name: new RegExp(`Conversation ${convId}\\b`) });
  await act(async () => button.click());
  await flush();
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

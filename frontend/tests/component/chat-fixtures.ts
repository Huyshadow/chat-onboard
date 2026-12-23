import { act, screen, within } from '@testing-library/react';
import type { ChatMessage, ChatStatus, Conversation } from '../../src/shared/ipc/channels/chat';
import { createDesktopChatAccess } from '../../src/renderer/features/chat/adapters/desktop/desktop-chat-access';
import { fakeDesktop, ok } from '../helpers/fake-desktop';

export const api = fakeDesktop.api;
const access = createDesktopChatAccess(api);
/** One stable object, as the app has: a new one per render would re-wire every effect that depends on it. */
export const desktopAccess = () => access;

// v1/2: the engine posted ENGINE_READY, so the window's Page sender mints ids.
export const ONLINE: ChatStatus = { state: 'online', node: 'cs-1', user: 'bob', device: 'electron-abc', pending: 0, engine: { readyId: 1, last: 0, serverOffset: 0, unsent: [] } };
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

/** Drafts kept in memory behind the chat database's draft calls, so a test controls what the composer restores. */
export function fakeDrafts(): Map<number, string> {
  const drafts = new Map<number, string>();
  api.chat.loadDraft.mockImplementation(async ({ convId }) => ok({ text: drafts.get(convId) ?? '' }));
  api.chat.saveDraft.mockImplementation(async ({ convId, text }) => {
    if (text === '') drafts.delete(convId);
    else drafts.set(convId, text);
    return ok({ saved: true as const });
  });
  return drafts;
}

export function signedIn(conversations: Conversation[] = [conv(1)]) {
  api.chat.status.mockResolvedValue(ok(ONLINE));
  api.chat.conversations.mockResolvedValue(ok({ items: conversations }));
  api.chat.messages.mockResolvedValue(ok({ messages: [], hasMore: false }));
  api.chat.markRead.mockResolvedValue(ok({ readSeq: 0 }));
}

export const page = (messages: ChatMessage[], hasMore = false) => ok({ messages, hasMore });

export const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

export const convList = () => within(screen.getByRole('navigation', { name: 'Conversations' }));
export const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
export const rows = () => screen.queryAllByTestId('chat-message');
export const bodies = () => rows().map((r) => r.querySelector('.chat-body')?.textContent ?? '');

/** `waitMs`: a start that stays offline shows the list only after OFFLINE_SHOW_MS. */
export async function openConversation(convId = 1, waitMs?: number) {
  await flush();
  const button = await convList().findByRole('button', { name: new RegExp(`Conversation ${convId}\\b`) }, waitMs === undefined ? undefined : { timeout: waitMs });
  await act(async () => button.click());
  await flush();
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

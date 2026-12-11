// The offline chat list on the desktop (spec step 4): the renderer's directory over the window DAL channels.
import { describe, expect, it } from 'vitest';
import { createDesktopChatAccess } from '../../src/renderer/features/chat/adapters/desktop/desktop-chat-access';
import type { DesktopApi } from '../../src/shared/desktop-api';
import type { ConversationTitle } from '../../src/shared/ipc/channels/chat';

const titles: ConversationTitle[] = [
  { convId: 1, kind: 'direct', title: null, peer: 'bob', memberCount: 2, members: [{ userId: 'bob', name: 'Bob B' }] },
  { convId: 2, kind: 'group', title: 'Team', peer: null, memberCount: 3, members: [] },
];

type Chat = DesktopApi['chat'];
function desktopApi(chat: Partial<Chat>): DesktopApi {
  return { chat: chat as Chat, settings: {} as DesktopApi['settings'] } as DesktopApi;
}

describe('desktop offline titles: the renderer directory', () => {
  it('keeps every successful answer and answers from what was kept when the account service is down', async () => {
    const kept: ConversationTitle[][] = [];
    const chat: Partial<Chat> = {
      conversationTitles: async () => ({ ok: true, data: { items: titles }, correlationId: '' }),
      keepTitles: async ({ items }) => { kept.push(items); return { ok: true, data: { saved: true }, correlationId: '' }; },
    };
    const { directory } = createDesktopChatAccess(desktopApi(chat));
    expect(await directory.conversations()).toMatchObject({ ok: true, data: { items: titles } });
    await Promise.resolve();
    expect(kept).toEqual([titles]);

    chat.conversationTitles = async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'down', retryable: true }, correlationId: '' });
    chat.keptTitles = async () => ({ ok: true, data: { items: titles }, correlationId: '' });
    expect(await createDesktopChatAccess(desktopApi(chat)).directory.conversations()).toEqual({ ok: true, data: { items: titles } });
  });

  it('still reports the failure when nothing was kept or the database cannot answer', async () => {
    const down = { ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'down', retryable: true }, correlationId: '' } as const;
    const api = desktopApi({ conversationTitles: async () => down, keptTitles: async () => down });
    expect(await createDesktopChatAccess(api).directory.conversations()).toEqual(down);
  });
});

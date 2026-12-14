import { describe, expect, it } from 'vitest';
import type { ConversationTitle, DirectoryPort } from '../../src/renderer/features/chat/application/directory/directory-port';
import { withOfflineTitles, type TitleCache } from '../../src/renderer/features/chat/application/directory/offline-directory';

const titles: ConversationTitle[] = [
  { convId: 1, kind: 'direct', title: null, peer: 'Bob', memberCount: 2, members: [] },
  { convId: 2, kind: 'group', title: 'Team', peer: null, memberCount: 3, members: [] },
];

function directory(answer: 'ok' | 'down'): DirectoryPort {
  return {
    conversations: async () => (answer === 'ok' ? { ok: true, data: { items: titles } } : { ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }),
    searchUsers: async () => ({ ok: true, data: { users: [], total: 0 } }),
    createConversation: async () => ({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } }),
    presence: async () => ({ ok: true, data: { online: [] } }),
  } as DirectoryPort;
}

function cache(initial: ConversationTitle[] = []): TitleCache & { saved: ConversationTitle[][] } {
  let rows = initial;
  const saved: ConversationTitle[][] = [];
  return { saved, save: (items) => { saved.push(items); rows = items; }, load: () => rows };
}

describe('offline chat list', () => {
  it('keeps every successful answer for later', async () => {
    const c = cache();
    expect(await withOfflineTitles(directory('ok'), c).conversations()).toEqual({ ok: true, data: { items: titles } });
    expect(c.saved).toEqual([titles]);
  });

  it('answers from what it kept when the account service is down, so names and titles still show', async () => {
    const c = cache(titles);
    expect(await withOfflineTitles(directory('down'), c).conversations()).toEqual({ ok: true, data: { items: titles } });
    expect(c.saved).toEqual([]);
  });

  it('still reports the failure when it has nothing kept', async () => {
    expect(await withOfflineTitles(directory('down'), cache()).conversations()).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it('leaves the other directory calls alone', async () => {
    const d = directory('down');
    const wrapped = withOfflineTitles(d, cache(titles));
    expect(await wrapped.createConversation({ members: ['bob'] } as never)).toEqual({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });
});

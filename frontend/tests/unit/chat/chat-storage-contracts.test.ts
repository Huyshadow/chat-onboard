import { describe, expect, it } from 'vitest';
import * as chat from '../../../src/shared/ipc/channels/chat';
import { IPC_CHANNELS, PORT_ONLY_CHANNELS } from '../../../src/shared/ipc/channels';
import { DAL_WINDOW_CHANNELS } from '../../../src/shared/ipc/dal';
import type { AnyChannel } from '../../../src/shared/ipc/contract';

function channel(name: string): AnyChannel {
  const found = (chat as Record<string, unknown>)[name];
  expect(found, name).toBeDefined();
  return found as AnyChannel;
}

describe('chat:presence channel', () => {
  const def = IPC_CHANNELS.find((c) => c.name === 'chat:presence');

  it('is an IPC channel that takes at most 100 account names and returns at most 100', () => {
    expect(def).toBeDefined();
    const names = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
    expect(def!.request.safeParse({ users: names(100) }).success).toBe(true);
    expect(def!.request.safeParse({ users: names(101) }).success).toBe(false);
    expect(def!.request.safeParse({ users: ['Not A Name'] }).success).toBe(false);
    expect(def!.response.safeParse({ online: names(100) }).success).toBe(true);
    expect(def!.response.safeParse({ online: names(101) }).success).toBe(false);
    expect([...def!.errors]).toEqual(['E_CHAT_NOT_CONFIGURED', 'E_CHAT_UNAVAILABLE']);
    expect(def!.log).toEqual([]);
  });
});

describe('chat storage contracts', () => {
  it('preserves draft whitespace and rejects oversized or untrusted payload fields', () => {
    const save = channel('chatSaveDraft');
    expect(save.request.parse({ convId: 1, text: ' \n draft \t' })).toEqual({ convId: 1, text: ' \n draft \t' });
    for (const payload of [{ convId: 0, text: '' }, { convId: -1, text: '' }, { convId: 1, text: 'x'.repeat(4001) },
      { convId: 1, text: '', identity: 'bob' }, { convId: 1, text: '', path: '/tmp/db' }, { convId: 1, text: '', key: 'secret' }]) {
      expect(save.request.safeParse(payload).success).toBe(false);
    }
    expect(channel('chatLoadDraft').request.safeParse({ convId: 0 }).success).toBe(false);
  });

  it('bounds search without granting renderer database selection', () => {
    const search = channel('chatSearch');
    expect(search.request.safeParse({ query: 'x'.repeat(201) }).success).toBe(false);
    expect(search.request.safeParse({ query: '', identity: 'bob' }).success).toBe(false);
    expect(search.response.safeParse({ hits: Array.from({ length: 51 }, () => ({ convId: 1, seq: 1, sender: 'bob', body: '', ts: 1 })) }).success).toBe(false);
  });

  it('routes database storage only through window ports', () => {
    for (const name of ['chatLoadDraft', 'chatSaveDraft', 'chatSearch']) {
      const def = channel(name);
      expect(DAL_WINDOW_CHANNELS).toContain(def);
      expect(PORT_ONLY_CHANNELS).toContain(def);
      expect(IPC_CHANNELS).not.toContain(def);
      expect(def.log).not.toContain('text');
      expect(def.log).not.toContain('query');
    }
  });
});

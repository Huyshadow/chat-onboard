import { describe, expect, it, vi } from 'vitest';
import { createChatHost, type ChatLink } from '../../../src/main/adapters/chat/chat-host';
import type { ToChat } from '../../../src/chat/adapters/port/port-protocol';
import { createLogger } from '../../../src/platform/logger';

const IDENTITY = { user: 'bob', device: 'pc', servers: [{ host: '127.0.0.1', port: 7001 }] } as const satisfies { user: string; device: string; servers: { host: '127.0.0.1'; port: number }[] };

function setup(getToken: () => Promise<string>) {
  const posted: ToChat[] = [];
  let deliver!: (raw: unknown) => void;
  const link: ChatLink = { post: (m) => void posted.push(m), onMessage: (l) => { deliver = l; }, onExit: () => undefined, kill: () => undefined };
  const host = createChatHost({ spawn: () => link, log: createLogger([() => undefined]), getToken });
  const tokens = () => posted.filter((m) => m.type === 'token' || m.type === 'tokenError');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { host, posted, tokens, settle, deliver: (raw: unknown) => deliver(raw) };
}

describe('chat host token channel', () => {
  it('answers a worker token request with the access token', async () => {
    const t = setup(async () => 'access-1');
    await t.host.configure({ identity: IDENTITY });
    t.deliver({ type: 'tokenRequest', id: 4 });
    await t.settle();
    expect(t.tokens()).toEqual([{ type: 'token', id: 4, token: 'access-1' }]);
  });

  it('names session_ended when the account session is over', async () => {
    const t = setup(() => Promise.reject(Object.assign(new Error('auth session_ended'), { code: 'session_ended' })));
    await t.host.configure({ identity: IDENTITY });
    t.deliver({ type: 'tokenRequest', id: 1 });
    await t.settle();
    expect(t.tokens()).toEqual([{ type: 'tokenError', id: 1, code: 'session_ended' }]);
  });

  it('reports any other failure as unavailable, never as an ended session', async () => {
    const t = setup(() => Promise.reject(new Error('boom')));
    await t.host.configure({ identity: IDENTITY });
    t.deliver({ type: 'tokenRequest', id: 2 });
    await t.settle();
    expect(t.tokens()).toEqual([{ type: 'tokenError', id: 2, code: 'unavailable' }]);
  });

  it('does not answer a worker that has been replaced', async () => {
    let release!: (token: string) => void;
    const getToken = vi.fn(() => new Promise<string>((resolve) => { release = resolve; }));
    const t = setup(getToken);
    await t.host.configure({ identity: IDENTITY });
    t.deliver({ type: 'tokenRequest', id: 3 });
    await t.settle();
    await t.host.configure(null);
    t.posted.length = 0;
    release('late');
    await t.settle();
    expect(t.tokens()).toEqual([]);
  });
});

describe('chat host react relay (desktop multi-react)', () => {
  it('passes each message reacts change on to its listeners, and drops one that fails the schema', async () => {
    const t = setup(async () => 'access-1');
    const seen: unknown[] = [];
    t.host.onMessageReacts((m) => seen.push(m));
    await t.host.configure({ identity: IDENTITY });
    const message = { convId: 3, seq: 9, reacts: { rows: [{ userId: 'bob', reactKey: 'heart', count: 2 }], pending: true, failed: false } };
    t.deliver({ type: 'messageReacts', message });
    t.deliver({ type: 'messageReacts', message: { ...message, seq: 0 } });
    expect(seen).toEqual([message]);
  });
});

import { describe, expect, it } from 'vitest';
import type { BrowserChatAccess } from '../../src/renderer/features/chat/application/chat-access';
import { createBrowserChatCoordinator, type BrowserChatView } from '../../src/renderer/features/chat/application/browser-chat';
import type { ChatViewAction, ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';

const SIGNED_OUT: ChatViewSnapshot = { state: 'off', user: null, server: null, node: null, conversations: [], messages: [] };
const online = (conversations: number[], body = ''): ChatViewSnapshot => ({ state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs', conversations, messages: body ? [{ key: 'k', convId: 1, seq: 1, sender: 'bob', body, ts: 1, state: 'sent', attachment: null }] : [] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture(directoryIds: number[] = []) {
  const known = new Set(directoryIds);
  const held: ChatViewMessage[] = [];
  const snapshots: { convId: number | undefined; reply: ReturnType<typeof deferred<ChatViewSnapshot>> }[] = [];
  const actions: { action: ChatViewAction; convId: number | undefined; reply: ReturnType<typeof deferred<ChatViewSnapshot>> }[] = [];
  const access: BrowserChatAccess = {
    kind: 'browser',
    snapshot: (convId) => { const reply = deferred<ChatViewSnapshot>(); snapshots.push({ convId, reply }); return reply.promise; },
    action: (action, convId) => { const reply = deferred<ChatViewSnapshot>(); actions.push({ action, convId, reply }); return reply.promise; },
    loaded: () => held,
  };
  const views: BrowserChatView[] = [];
  let key = 0;
  const coordinator = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: (v) => views.push(v), newRequestKey: () => `key-${++key}`, directoryIds: () => known });
  const last = () => views.at(-1)!;
  return { coordinator, snapshots, actions, views, last, known, held };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('browser chat coordinator', () => {
  it('publishes a polled snapshot and clears an outage', async () => {
    const f = fixture();
    const polling = f.coordinator.poll();
    f.snapshots[0]!.reply.reject(new Error('Bridge unavailable.'));
    await polling;
    expect(f.last().outage).toBe('Bridge unavailable.');
    const again = f.coordinator.poll();
    f.snapshots[1]!.reply.resolve(online([1, 2]));
    await again;
    expect(f.last()).toMatchObject({ outage: null, selected: undefined });
    expect(f.last().snapshot.conversations).toEqual([1, 2]);
  });

  it('an older poll cannot replace a newer action result', async () => {
    const f = fixture();
    const polling = f.coordinator.poll();
    const acting = f.coordinator.act({ type: 'configure', user: 'alice' });
    f.actions[0]!.reply.resolve(online([1], 'fresh'));
    await acting;
    f.snapshots[0]!.reply.resolve(SIGNED_OUT);
    await polling;
    expect(f.last().snapshot.user).toBe('alice');
    expect(f.last().snapshot.messages[0]?.body).toBe('fresh');
  });

  it('skips polling while an action runs', async () => {
    const f = fixture();
    const acting = f.coordinator.act({ type: 'signOut' });
    await f.coordinator.poll();
    expect(f.snapshots).toHaveLength(0);
    f.actions[0]!.reply.resolve(SIGNED_OUT);
    await acting;
  });

  it('refuses a second action while one is running', async () => {
    const f = fixture();
    const first = f.coordinator.act({ type: 'signOut' });
    expect(await f.coordinator.act({ type: 'signOut' })).toBe(false);
    f.actions[0]!.reply.resolve(SIGNED_OUT);
    expect(await first).toBe(true);
    expect(f.actions).toHaveLength(1);
  });

  it('keeps one request key across an uncertain send of the same text, then mints a new one', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[0]!.reply.reject(new Error('timeout'));
    expect(await first).toBe(false);
    expect(f.last().error).toBe('timeout');
    const retry = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[1]!.reply.resolve(online([1]));
    expect(await retry).toBe(true);
    const edited = f.coordinator.act({ type: 'send', body: 'hi!' });
    f.actions[2]!.reply.resolve(online([1]));
    await edited;
    const keys = f.actions.map((a) => (a.action.type === 'send' ? a.action.requestKey : null));
    expect(keys).toEqual(['key-1', 'key-1', 'key-2']);
    const again = f.coordinator.act({ type: 'send', body: 'hi!' });
    f.actions[3]!.reply.resolve(online([1]));
    await again;
    expect((f.actions[3]!.action as { requestKey: string }).requestKey).toBe('key-3');
  });

  it('a different conversation or text starts a new key', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const a = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[0]!.reply.reject(new Error('timeout'));
    await a;
    f.coordinator.selectConversation(2);
    const b = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[1]!.reply.reject(new Error('timeout'));
    await b;
    expect(f.actions.map((x) => (x.action as { requestKey: string }).requestKey)).toEqual(['key-1', 'key-2']);
  });

  it('edited text after an uncertain send gets a new key', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const a = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[0]!.reply.reject(new Error('timeout'));
    await a;
    const b = f.coordinator.act({ type: 'send', body: 'hi there' });
    f.actions[1]!.reply.reject(new Error('timeout'));
    await b;
    expect(f.actions.map((x) => (x.action as { requestKey: string }).requestKey)).toEqual(['key-1', 'key-2']);
  });

  it('will not send without a selected conversation', async () => {
    const f = fixture();
    const p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([]));
    await p;
    expect(f.last().selected).toBeUndefined();
    expect(await f.coordinator.act({ type: 'send', body: 'hi' })).toBe(false);
    expect(f.actions).toHaveLength(0);
  });

  it('nothing is selected at start, whatever the worker lists', async () => {
    const f = fixture([5]);
    const p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1, 2]));
    await p;
    expect(f.last().selected).toBeUndefined();
  });

  it('a selected conversation the worker does not list stays selected while directoryIds has it', async () => {
    const f = fixture([9]);
    f.coordinator.selectConversation(9);
    const p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1, 2]));
    await p;
    expect(f.last().selected).toBe(9);
    f.known.delete(9);
    const again = f.coordinator.poll();
    f.snapshots[1]!.reply.resolve(online([1, 2]));
    await again;
    expect(f.last().selected).toBeUndefined();
  });

  it('a selection that is in neither source is cleared, not moved to another conversation', async () => {
    const f = fixture([3]);
    f.coordinator.selectConversation(7);
    let p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1, 2, 7]));
    await p;
    expect(f.last().selected).toBe(7);
    p = f.coordinator.poll();
    f.snapshots[1]!.reply.resolve(online([1, 2]));
    await p;
    expect(f.last().selected).toBeUndefined();
  });

  it('an action result that drops the selection clears it too', async () => {
    const f = fixture();
    f.coordinator.selectConversation(4);
    const acting = f.coordinator.act({ type: 'configure', user: 'alice' });
    f.actions[0]!.reply.resolve(online([1]));
    await acting;
    expect(f.last().selected).toBeUndefined();
  });

  it('selecting undefined goes back to nothing selected, and a send then has no target', async () => {
    const f = fixture();
    f.coordinator.selectConversation(2);
    expect(f.last().selected).toBe(2);
    f.coordinator.selectConversation(undefined);
    expect(f.last().selected).toBeUndefined();
    expect(await f.coordinator.act({ type: 'send', body: 'hi' })).toBe(false);
  });

  it('the view carries loaded: every message the page holds', async () => {
    const f = fixture();
    const kept: ChatViewMessage = { key: '2:1', convId: 2, seq: 1, sender: 'bob', body: 'elsewhere', ts: 1, state: 'sent', attachment: null };
    f.held.push(kept);
    const p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1, 2]));
    await p;
    expect(f.last().loaded).toEqual([kept]);
    f.coordinator.selectConversation(1);
    expect(f.last().loaded).toEqual([kept]);
  });

  it('a poll for the previous conversation cannot replace the newly selected one', async () => {
    const f = fixture();
    const first = f.coordinator.poll();
    f.coordinator.selectConversation(2);
    const second = f.coordinator.poll();
    f.snapshots[1]!.reply.resolve(online([1, 2], 'two'));
    await second;
    f.snapshots[0]!.reply.resolve(online([1, 2], 'one'));
    await first;
    expect(f.last().selected).toBe(2);
    expect(f.last().snapshot.messages[0]?.body).toBe('two');
  });

  it('polls and acts for the selected conversation', async () => {
    const f = fixture();
    f.coordinator.selectConversation(3);
    const p = f.coordinator.poll();
    expect(f.snapshots[0]!.convId).toBe(3);
    f.snapshots[0]!.reply.resolve(online([3]));
    await p;
    const a = f.coordinator.act({ type: 'retry', clientMsgId: 'x' });
    expect(f.actions[0]!.convId).toBe(3);
    f.actions[0]!.reply.resolve(online([3]));
    await a;
  });

  it('sign-out invalidates a pending poll and forgets the retained send key', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[0]!.reply.reject(new Error('timeout'));
    await first;
    const polling = f.coordinator.poll();
    const out = f.coordinator.act({ type: 'signOut' });
    f.actions[0 + 1]!.reply.resolve(SIGNED_OUT);
    await out;
    f.snapshots[0]!.reply.resolve(online([1], 'stale'));
    await polling;
    expect(f.last().snapshot.user).toBeNull();
    const signedBackIn = f.coordinator.poll();
    f.snapshots[1]!.reply.resolve(online([1]));
    await signedBackIn;
    // Signing out cleared the selection; the person picks a conversation again.
    f.coordinator.selectConversation(1);
    const next = f.coordinator.act({ type: 'send', body: 'hi' });
    f.actions[2]!.reply.resolve(online([1]));
    await next;
    expect((f.actions[2]!.action as { requestKey: string }).requestKey).toBe('key-2');
  });

  it('after dispose a late poll or action publishes nothing', async () => {
    const f = fixture();
    const polling = f.coordinator.poll();
    const acting = f.coordinator.act({ type: 'signOut' });
    await tick();
    const before = f.views.length;
    f.coordinator.dispose();
    f.snapshots[0]!.reply.resolve(online([1]));
    f.actions[0]!.reply.resolve(SIGNED_OUT);
    await Promise.all([polling, acting]);
    expect(f.views).toHaveLength(before);
    expect(await f.coordinator.act({ type: 'signOut' })).toBe(false);
  });

  it('only ever calls the browser access operations', async () => {
    const f = fixture();
    const p = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1]));
    await p;
    expect(Object.keys(f.coordinator).sort()).toEqual(['act', 'dispose', 'poll', 'selectConversation']);
  });
});

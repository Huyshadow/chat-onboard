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
  const progressListeners = new Set<(p: { clientMsgId: string; done: number; total: number }) => void>();
  const held: ChatViewMessage[] = [];
  const snapshots: { convId: number | undefined; reply: ReturnType<typeof deferred<ChatViewSnapshot>> }[] = [];
  const actions: { action: ChatViewAction; convId: number | undefined; reply: ReturnType<typeof deferred<ChatViewSnapshot>> }[] = [];
  let minted = 0;
  // An id the Worker no longer knew, and the one it sent the text under instead.
  const renamed = new Map<string, string>();
  const access: BrowserChatAccess = {
    kind: 'browser',
    snapshot: (convId) => { const reply = deferred<ChatViewSnapshot>(); snapshots.push({ convId, reply }); return reply.promise; },
    action: (action, convId) => { const reply = deferred<ChatViewSnapshot>(); actions.push({ action, convId, reply }); return reply.promise; },
    // The Worker mints a text send's id at once: 5001, 5002, …
    newId: async () => String(5_000 + ++minted),
    send: (action, convId) => {
      const reply = deferred<ChatViewSnapshot>();
      actions.push({ action, convId, reply });
      return reply.promise.then((snapshot) => ({ snapshot, clientMsgId: renamed.get(action.clientMsgId) ?? action.clientMsgId }));
    },
    loaded: () => held,
    onProgress: (cb) => { progressListeners.add(cb); return () => { progressListeners.delete(cb); }; },
  };
  const emitProgress = (clientMsgId: string, done: number, total: number) => { for (const cb of progressListeners) cb({ clientMsgId, done, total }); };
  const views: BrowserChatView[] = [];
  let key = 0;
  const coordinator = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: (v) => views.push(v), newRequestKey: () => `key-${++key}`, directoryIds: () => known, errorText: (code) => `copy:${code}` });
  const last = () => views.at(-1)!;
  return { coordinator, snapshots, actions, views, last, known, held, emitProgress, progressListeners, renamed };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const idOf = (a: { action: ChatViewAction }) => (a.action.type === 'send' ? a.action.clientMsgId : null);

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

  it('keeps one id across an uncertain send of the same text, then mints a new one', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[0]!.reply.reject(new Error('timeout'));
    expect(await first).toBe(false);
    expect(f.last().error).toBe('timeout');
    const retry = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[1]!.reply.resolve(online([1]));
    expect(await retry).toBe(true);
    const edited = f.coordinator.act({ type: 'send', body: 'hi!' });
    await tick();
    f.actions[2]!.reply.resolve(online([1]));
    await edited;
    expect(f.actions.map(idOf)).toEqual(['5001', '5001', '5002']);
    const again = f.coordinator.act({ type: 'send', body: 'hi!' });
    await tick();
    f.actions[3]!.reply.resolve(online([1]));
    await again;
    expect(idOf(f.actions[3]!)).toBe('5003');
  });

  it('draws a text send under the id the Worker minted, before the Worker answers the send; the row replaces it', async () => {
    const f = fixture();
    const polling = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1], 'm1'));
    await polling;
    f.coordinator.selectConversation(1);
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    const drawn = f.last().snapshot.messages;
    expect(drawn.map((m) => m.body)).toEqual(['m1', 'hi']);
    expect(drawn.at(-1)).toMatchObject({ key: '5001', convId: 1, seq: null, sender: 'alice', state: 'pending', ts: 5_001 });
    expect(f.actions[0]!.action).toEqual({ type: 'send', convId: 1, body: 'hi', clientMsgId: '5001' });
    const saved: ChatViewMessage = { key: '5001', convId: 1, seq: null, sender: 'alice', body: 'hi', ts: 5_001, state: 'pending', attachment: null };
    f.actions[0]!.reply.resolve({ ...online([1], 'm1'), messages: [...online([1], 'm1').messages, saved] });
    expect(await sending).toBe(true);
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['k', '5001']);
  });

  it('keeps the bubble when the send is answered before its row arrives, so the row never leaves the thread', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'one' });
    await tick();
    // The answer comes before the Worker's row: the bubble stays (dropping it here was the flicker on every send).
    f.actions[0]!.reply.resolve(online([1]));
    expect(await first).toBe(true);
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['5001']);
    // A second send while the first row is still on its way: both bubbles stay.
    const second = f.coordinator.act({ type: 'send', body: 'two' });
    await tick();
    f.actions[1]!.reply.resolve(online([1]));
    await second;
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['5001', '5002']);
    // The first row arrives (sent, under its id): it takes that bubble's place, and only that one's.
    const polling = f.coordinator.poll();
    const row: ChatViewMessage = { key: '5001', convId: 1, seq: 1, sender: 'alice', body: 'one', ts: 2, state: 'sent', attachment: null };
    f.snapshots[0]!.reply.resolve({ ...online([1]), messages: [row] });
    await polling;
    expect(f.last().snapshot.messages.map((m) => [m.key, m.state])).toEqual([['5001', 'sent'], ['5002', 'pending']]);
  });

  it('moves the bubble when the Worker sent the text under a new id (its session reopened)', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    f.renamed.set('5001', '7000');
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[0]!.reply.resolve(online([1]));
    expect(await sending).toBe(true);
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['7000']);
  });

  it('a refused send takes its bubble away', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    expect(f.last().snapshot.messages.map((m) => m.body)).toEqual(['hi']);
    f.actions[0]!.reply.reject(new Error('E_CHAT_UNAVAILABLE'));
    expect(await sending).toBe(false);
    expect(f.last().snapshot.messages).toEqual([]);
  });

  it('a different conversation or text starts a new id', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const a = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[0]!.reply.reject(new Error('timeout'));
    await a;
    f.coordinator.selectConversation(2);
    const b = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[1]!.reply.reject(new Error('timeout'));
    await b;
    expect(f.actions.map(idOf)).toEqual(['5001', '5002']);
  });

  it('edited text after an uncertain send gets a new id', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const a = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
    f.actions[0]!.reply.reject(new Error('timeout'));
    await a;
    const b = f.coordinator.act({ type: 'send', body: 'hi there' });
    await tick();
    f.actions[1]!.reply.reject(new Error('timeout'));
    await b;
    expect(f.actions.map(idOf)).toEqual(['5001', '5002']);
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

  it('sign-out invalidates a pending poll and forgets the retained send id', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'hi' });
    await tick();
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
    await tick();
    f.actions[2]!.reply.resolve(online([1]));
    await next;
    expect(idOf(f.actions[2]!)).toBe('5002');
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

  describe('attachments', () => {
    const file = new File([new Uint8Array([1])], 'a.png');
    const uploadingMsg = (key: string): ChatViewMessage => ({ key, convId: 1, seq: null, sender: 'alice', body: '', ts: 1, state: 'uploading', attachment: { mediaId: null, name: 'a.png', size: 1, kind: 'image' } });

    async function open(f: ReturnType<typeof fixture>) {
      f.coordinator.selectConversation(1);
    }

    it('sends a file with the caption, the open conversation and its own key', async () => {
      const f = fixture();
      await open(f);
      const acting = f.coordinator.act({ type: 'sendFile', file, body: 'look' });
      expect(f.actions[0]!.action).toEqual({ type: 'sendFile', convId: 1, body: 'look', requestKey: 'key-1', file });
      f.actions[0]!.reply.resolve(online([1]));
      expect(await acting).toBe(true);
    });

    it('reuses the key when the same pick is retried after a failure, and takes a new one after success', async () => {
      const f = fixture();
      await open(f);
      const first = f.coordinator.act({ type: 'sendFile', file, body: '' });
      f.actions[0]!.reply.reject(new Error('Chat request failed.'));
      expect(await first).toBe(false);
      const retry = f.coordinator.act({ type: 'sendFile', file, body: '' });
      expect((f.actions[1]!.action as { requestKey: string }).requestKey).toBe('key-1');
      f.actions[1]!.reply.resolve(online([1]));
      await retry;
      const next = f.coordinator.act({ type: 'sendFile', file, body: '' });
      expect((f.actions[2]!.action as { requestKey: string }).requestKey).toBe('key-2');
      f.actions[2]!.reply.resolve(online([1]));
      await next;
      // A different File is a different pick, even with the same name.
      const other = f.coordinator.act({ type: 'sendFile', file: new File([new Uint8Array([1])], 'a.png'), body: '' });
      expect((f.actions[3]!.action as { requestKey: string }).requestKey).toBe('key-3');
      f.actions[3]!.reply.resolve(online([1]));
      await other;
    });

    it('does nothing without an open conversation', async () => {
      const f = fixture();
      expect(await f.coordinator.act({ type: 'sendFile', file, body: '' })).toBe(false);
      expect(f.actions).toHaveLength(0);
    });

    it('passes discard through', async () => {
      const f = fixture();
      const acting = f.coordinator.act({ type: 'discard', clientMsgId: 'k1' });
      expect(f.actions[0]!.action).toEqual({ type: 'discard', clientMsgId: 'k1' });
      f.actions[0]!.reply.resolve(online([1]));
      await acting;
    });

    it('shows the copy for a Worker error code, and any other message as it is', async () => {
      const f = fixture();
      await open(f);
      const first = f.coordinator.act({ type: 'sendFile', file, body: '' });
      f.actions[0]!.reply.reject(new Error('E_ATTACHMENT_NOT_SAVED'));
      await first;
      expect(f.last().error).toBe('copy:E_ATTACHMENT_NOT_SAVED');
      const second = f.coordinator.act({ type: 'send', body: 'x' });
      await tick();
      f.actions[1]!.reply.reject(new Error('Chat is not connected.'));
      await second;
      expect(f.last().error).toBe('Chat is not connected.');
    });

    it('keeps upload progress by message, drops it when the upload finishes or the message leaves uploading', async () => {
      const f = fixture();
      f.emitProgress('p1', 2, 5);
      f.emitProgress('p2', 1, 5);
      expect(f.last().progress.get('p1')).toEqual({ done: 2, total: 5 });
      f.emitProgress('p1', 5, 5);
      expect(f.last().progress.has('p1')).toBe(false);
      f.held.push({ ...uploadingMsg('p2'), state: 'pending' });
      const polling = f.coordinator.poll();
      f.snapshots[0]!.reply.resolve(online([1]));
      await polling;
      expect(f.last().progress.size).toBe(0);
    });

    it('keeps progress for a message that is still uploading across a poll', async () => {
      const f = fixture();
      f.emitProgress('p1', 2, 5);
      f.held.push(uploadingMsg('p1'));
      const polling = f.coordinator.poll();
      f.snapshots[0]!.reply.resolve(online([1]));
      await polling;
      expect(f.last().progress.get('p1')).toEqual({ done: 2, total: 5 });
    });

    it('stops listening to progress when disposed', () => {
      const f = fixture();
      expect(f.progressListeners.size).toBe(1);
      f.coordinator.dispose();
      expect(f.progressListeners.size).toBe(0);
    });
  });
});

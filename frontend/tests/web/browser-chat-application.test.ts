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
  const olders: { convId: number; beforeSeq: number; reply: ReturnType<typeof deferred<{ more: boolean }>> }[] = [];
  const access: BrowserChatAccess = {
    kind: 'browser',
    snapshot: (convId) => { const reply = deferred<ChatViewSnapshot>(); snapshots.push({ convId, reply }); return reply.promise; },
    action: (action, convId) => { const reply = deferred<ChatViewSnapshot>(); actions.push({ action, convId, reply }); return reply.promise; },
    loaded: () => held,
    older: (convId, beforeSeq) => { const reply = deferred<{ more: boolean }>(); olders.push({ convId, beforeSeq, reply }); return reply.promise; },
    onProgress: (cb) => { progressListeners.add(cb); return () => { progressListeners.delete(cb); }; },
  };
  const emitProgress = (clientMsgId: string, done: number, total: number) => { for (const cb of progressListeners) cb({ clientMsgId, done, total }); };
  const views: BrowserChatView[] = [];
  const coordinator = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: (v) => views.push(v), directoryIds: () => known, errorText: (code) => `copy:${code}` });
  const last = () => views.at(-1)!;
  return { coordinator, access, snapshots, actions, olders, views, last, known, held, emitProgress, progressListeners };
}
/** The client_msg_id the page minted for each send or file action (v1/2), in order. */
const idsOf = (f: { actions: { action: ChatViewAction }[] }) =>
  f.actions.map(({ action }) => (action.type === 'send' || action.type === 'sendFile' ? action.clientMsgId : null));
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

  it('markReactionPlayed while a tap is in flight is still delivered', async () => {
    const f = fixture();
    const tapping = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    expect(await f.coordinator.act({ type: 'markReactionPlayed', convId: 1, seq: 2, rev: 4 })).toBe(true);
    expect(f.actions.map((a) => a.action)).toEqual([
      { type: 'react', convId: 1, seq: 1, reactId: 'r-1' },
      { type: 'markReactionPlayed', convId: 1, seq: 2, rev: 4 },
    ]);
    // Fire and forget: the tap finishes on its own, whenever the mark is answered or refused.
    f.actions[1]!.reply.reject(new Error('Reactions are not available.'));
    f.actions[0]!.reply.resolve(online([1]));
    expect(await tapping).toBe(true);
    // A tap right after the mark is not refused either: the mark never holds the queue.
    const marking = f.coordinator.act({ type: 'markReactionPlayed', convId: 1, seq: 3, rev: 5 });
    const second = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    f.actions[3]!.reply.resolve(online([1]));
    expect(await second).toBe(true);
    expect(await marking).toBe(true);
  });

  it('markReactionPlayed never shows the picker busy', async () => {
    const f = fixture();
    const before = f.views.length;
    await f.coordinator.act({ type: 'markReactionPlayed', convId: 1, seq: 2, rev: 4 });
    f.actions[0]!.reply.resolve(online([1], 'late'));
    await tick();
    // Nothing is published for it: not busy, no error, and its late answer does not replace the page's snapshot.
    expect(f.views.slice(before).some((v) => v.busy)).toBe(false);
    expect(f.views).toHaveLength(before);
    // A refused mark shows no error either.
    await f.coordinator.act({ type: 'markReactionPlayed', convId: 1, seq: 2, rev: 5 });
    f.actions[1]!.reply.reject(new Error('Reactions are not available.'));
    await tick();
    expect(f.views).toHaveLength(before);
  });

  it('a quick run of taps is never busy and none is refused, so rows and the composer stay as they are', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const before = f.views.length;
    const taps = [
      f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' }),
      f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' }),
      f.coordinator.act({ type: 'clearReacts', convId: 1, seq: 1 }),
    ];
    expect(f.actions).toHaveLength(3);
    // Nothing is published until an answer comes, and no view is ever busy.
    expect(f.views).toHaveLength(before);
    for (const a of f.actions) a.reply.resolve(online([1], 'reacted'));
    expect(await Promise.all(taps)).toEqual([true, true, true]);
    expect(f.views.slice(before).some((v) => v.busy)).toBe(false);
    expect(f.last().snapshot.messages[0]?.body).toBe('reacted');
  });

  it('a tap while a send runs is delivered; a send never makes the composer busy (v1/2: sends queue in id order)', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    const second = f.coordinator.act({ type: 'send', body: 'there' });
    const tapping = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    expect(f.actions.map((a) => a.action.type)).toEqual(['send', 'send', 'react']);
    const ids = idsOf(f);
    expect(Number(ids[1])).toBeGreaterThan(Number(ids[0]));
    f.actions[2]!.reply.resolve(online([1]));
    expect(await tapping).toBe(true);
    expect(f.last().busy).toBe(false);
    f.actions[0]!.reply.resolve(online([1]));
    f.actions[1]!.reply.resolve(online([1]));
    expect(await sending).toBe(true);
    expect(await second).toBe(true);
    expect(f.last().busy).toBe(false);
  });

  it('no id before ENGINE_READY; held msgs get ids after last, in order (web)', async () => {
    const f = fixture();
    let hear: ((e: import('../../src/shared/domain/chat-view').ChatViewEngineEvent) => void) | undefined;
    const coordinator = createBrowserChatCoordinator({
      access: { ...f.access, onEngine: (cb) => { hear = cb; return () => { hear = undefined; }; } },
      signedOut: SIGNED_OUT, publish: () => undefined, directoryIds: () => new Set(),
    });
    coordinator.selectConversation(1);
    const a = coordinator.act({ type: 'send', body: 'a' });
    const b = coordinator.act({ type: 'send', body: 'b' });
    expect(f.actions).toHaveLength(0);
    hear!({ type: 'ready', last: 9_000_000_000_000, serverOffset: 0, unsent: [] });
    expect(f.actions.map(({ action }) => action)).toEqual([
      { type: 'send', convId: 1, body: 'a', clientMsgId: '9000000000001', ts: 9000000000001, held: true },
      { type: 'send', convId: 1, body: 'b', clientMsgId: '9000000000002', ts: 9000000000002, held: true },
    ]);
    f.actions[0]!.reply.resolve(online([1]));
    f.actions[1]!.reply.resolve(online([1]));
    expect(await a).toBe(true);
    expect(await b).toBe(true);
  });

  it('a refused tap shows its error; the next tap clears it', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const tapping = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    f.actions[0]!.reply.reject(new Error('E_RATE_LIMITED'));
    expect(await tapping).toBe(false);
    expect(f.last().error).toBe('copy:E_RATE_LIMITED');
    const again = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    expect(f.last().error).toBeNull();
    f.actions[1]!.reply.resolve(online([1]));
    await again;
  });

  it('a tap answered after the reader moved to another conversation is not applied', async () => {
    const f = fixture([1, 2]);
    f.coordinator.selectConversation(1);
    const tapping = f.coordinator.act({ type: 'react', convId: 1, seq: 1, reactId: 'r-1' });
    f.coordinator.selectConversation(2);
    const before = f.views.length;
    f.actions[0]!.reply.resolve(online([1], 'old chat'));
    expect(await tapping).toBe(true);
    expect(f.views).toHaveLength(before);
    expect(f.last().selected).toBe(2);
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
    const ids = idsOf(f);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
    const again = f.coordinator.act({ type: 'send', body: 'hi!' });
    f.actions[3]!.reply.resolve(online([1]));
    await again;
    expect(new Set(idsOf(f)).size).toBe(3);
  });

  it('draws a text send as sending before the Worker answers; the row it answers with replaces it', async () => {
    const f = fixture();
    const polling = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve(online([1], 'm1'));
    await polling;
    f.coordinator.selectConversation(1);
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    const drawn = f.last().snapshot.messages;
    expect(drawn.map((m) => m.body)).toEqual(['m1', 'hi']);
    expect(drawn.at(-1)).toMatchObject({ key: 'l:p1', requestKey: 'p1', convId: 1, seq: null, sender: 'alice', state: 'pending' });
    const id = idsOf(f)[0]!;
    // The Worker's row is keyed by the id the page minted; it takes the bubble's place under the bubble's React key.
    const saved: ChatViewMessage = { key: id, convId: 1, seq: null, sender: 'alice', body: 'hi', ts: 2, state: 'pending', attachment: null };
    f.actions[0]!.reply.resolve({ ...online([1], 'm1'), messages: [...online([1], 'm1').messages, saved] });
    expect(await sending).toBe(true);
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['k', id]);
    expect(f.last().snapshot.messages.at(-1)!.requestKey).toBe('p1');
  });

  it('keeps the bubble when the send is answered before its row arrives, so the row never leaves the thread', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const first = f.coordinator.act({ type: 'send', body: 'one' });
    // The answer comes before the Worker's row: the bubble stays (dropping it here was the flicker on every send).
    f.actions[0]!.reply.resolve(online([1]));
    expect(await first).toBe(true);
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['l:p1']);
    // A second send while the first row is still on its way: both bubbles stay.
    const second = f.coordinator.act({ type: 'send', body: 'two' });
    f.actions[1]!.reply.resolve(online([1]));
    await second;
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual(['l:p1', 'l:p2']);
    // The first row arrives (sent, under its client_msg_id): it takes that bubble's place, and only that one's.
    const polling = f.coordinator.poll();
    const id = idsOf(f)[0]!;
    const row: ChatViewMessage = { key: id, convId: 1, seq: 1, sender: 'alice', body: 'one', ts: 2, state: 'sent', attachment: null };
    f.snapshots[0]!.reply.resolve({ ...online([1]), messages: [row] });
    await polling;
    expect(f.last().snapshot.messages.map((m) => m.key)).toEqual([id, 'l:p2']);
  });

  it('a refused send takes its bubble away', async () => {
    const f = fixture();
    f.coordinator.selectConversation(1);
    const sending = f.coordinator.act({ type: 'send', body: 'hi' });
    expect(f.last().snapshot.messages.map((m) => m.body)).toEqual(['hi']);
    f.actions[0]!.reply.reject(new Error('E_CHAT_UNAVAILABLE'));
    expect(await sending).toBe(false);
    expect(f.last().snapshot.messages).toEqual([]);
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
    expect(new Set(idsOf(f)).size).toBe(2);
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
    expect(new Set(idsOf(f)).size).toBe(2);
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
    // Signing out dropped the uncertain id: the same text is a new message.
    expect(idsOf(f)[2]).not.toBe(idsOf(f)[0]);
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
    expect(Object.keys(f.coordinator).sort()).toEqual(['act', 'dispose', 'loadOlder', 'poll', 'selectConversation']);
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
      expect(f.actions[0]!.action).toEqual({ type: 'sendFile', convId: 1, body: 'look', clientMsgId: expect.stringMatching(/^\d+$/), ts: expect.any(Number), file });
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
      expect(idsOf(f)[1]).toBe(idsOf(f)[0]);
      f.actions[1]!.reply.resolve(online([1]));
      await retry;
      const next = f.coordinator.act({ type: 'sendFile', file, body: '' });
      expect(idsOf(f)[2]).not.toBe(idsOf(f)[1]);
      f.actions[2]!.reply.resolve(online([1]));
      await next;
      // A different File is a different pick, even with the same name.
      const other = f.coordinator.act({ type: 'sendFile', file: new File([new Uint8Array([1])], 'a.png'), body: '' });
      expect(new Set(idsOf(f)).size).toBe(3);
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

  it('load older asks before the oldest row shown in the open chat, then reads the page again', async () => {
    const f = fixture([1]);
    const rows = (from: number, to: number): ChatViewMessage[] => Array.from({ length: to - from + 1 }, (_, i) => ({ key: `1:${from + i}`, convId: 1, seq: from + i, sender: 'bob', body: `m${from + i}`, ts: from + i, state: 'sent', attachment: null }));
    f.coordinator.selectConversation(1);
    const polling = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve({ ...online([1]), messages: [...rows(51, 100), { key: 'other', convId: 2, seq: 3, sender: 'bob', body: 'x', ts: 1, state: 'sent', attachment: null }] });
    await polling;
    expect(f.last().hasOlder).toBe(true);
    const loading = f.coordinator.loadOlder();
    expect(f.olders.map(({ convId, beforeSeq }) => [convId, beforeSeq])).toEqual([[1, 51]]);
    // A second ask while one runs is the same one.
    void f.coordinator.loadOlder();
    expect(f.olders).toHaveLength(1);
    f.olders[0]!.reply.resolve({ more: false });
    await tick();
    f.snapshots[1]!.reply.resolve({ ...online([1]), messages: rows(31, 100) });
    await loading;
    expect(f.last().snapshot.messages[0]!.seq).toBe(31);
    // Nothing older is left on the server: no more asks for this chat.
    expect(f.last().hasOlder).toBe(false);
    await f.coordinator.loadOlder();
    expect(f.olders).toHaveLength(1);
  });

  it('a chat whose oldest row is the first one has nothing older', async () => {
    const f = fixture([1]);
    f.coordinator.selectConversation(1);
    const polling = f.coordinator.poll();
    f.snapshots[0]!.reply.resolve({ ...online([1]), messages: [{ key: '1:1', convId: 1, seq: 1, sender: 'bob', body: 'first', ts: 1, state: 'sent', attachment: null }] });
    await polling;
    expect(f.last().hasOlder).toBe(false);
  });
});


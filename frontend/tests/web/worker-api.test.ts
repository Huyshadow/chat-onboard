import type { ReactEvent } from '../../src/shared/domain/chat-domain';
import { describe, expect, it } from 'vitest';
import { createWebSessionApplication, WEB_SESSION_LIMITS } from '../../src/chat/application/web-session';
import type { WebSessionEngine } from '../../src/chat/application/web-session-ports';
import { createReactStillUrls } from '../../src/renderer/features/chat/adapters/web/react-still-urls';
import { createWorkerChatApi } from '../../src/renderer/features/chat/adapters/web/worker-api';
import type { ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import type { StoredMessage } from '../../src/shared/domain/chat-domain';
import type { OutboxEntry } from '../../src/chat/application/persistence';
import { MAX_SNAPSHOT_MESSAGES } from '../../src/shared/limits';
import { SESSION_ENDED } from '../../src/shared/domain/auth-copy';
import { SIGNED_OUT } from '../../src/shared/web-chat';
import { FromWorker, ToWorker } from '../../src/shared/web-worker-protocol';
import { chatReactBatch, ReactEventWire } from '../../src/shared/ipc/channels/chat';

class FakeWorker extends EventTarget {
  posted: ToWorker[] = [];
  postMessage(message: ToWorker) { this.posted.push(message); }
  emit(data: unknown) { this.dispatchEvent(Object.assign(new Event('message'), { data })); }
  fail(type: 'error' | 'messageerror') { this.dispatchEvent(new Event(type)); }
}

function setup() {
  const worker = new FakeWorker();
  const api = createWorkerChatApi(worker);
  return { worker, api };
}

const stored = (seq: number, convId = 1): StoredMessage => ({ convId, serverId: seq, serverMsgId: `s${seq}`, sender: 'bob', body: `message ${seq}`, ts: seq });
const view = (m: StoredMessage): ChatViewMessage => ({ key: `${m.convId}:${m.serverId}`, convId: m.convId, seq: m.serverId, sender: m.sender, body: m.body, ts: m.ts, state: 'sent', attachment: null });
const pendingView = (key: string, state: 'pending' | 'failed' = 'pending', convId = 1): ChatViewMessage => ({ key, convId, seq: null, sender: 'alice', body: `body ${key}`, ts: 1_000, state, attachment: null });
const head = (messages: ChatViewMessage[], convs = [1]): ChatViewSnapshot => ({ state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: convs, messages });
const snapshotMessage = (messages: ChatViewMessage[], convs = [1]): FromWorker => {
  const byConv: Record<string, ChatViewMessage[]> = {};
  for (const id of convs) byConv[id] = messages.filter((m) => m.convId === id);
  return { type: 'snapshot', snapshot: head(messages, convs), byConv };
};

describe('worker chat api', () => {
  it('keeps the page and the bridge on the same snapshot limit', () => {
    expect(MAX_SNAPSHOT_MESSAGES).toBe(WEB_SESSION_LIMITS.snapshotMessages);
  });

  it('shows the signed-out view until the worker says otherwise', async () => {
    expect(await setup().api.snapshot()).toEqual(SIGNED_OUT);
  });

  it('equals a fresh attach after a snapshot and two deltas', async () => {
    const { worker, api } = setup();
    const sent = Array.from({ length: 305 }, (_, i) => stored(i + 1));
    const pending: OutboxEntry = { clientMsgId: 'p1', convId: 1, body: 'body p1', ts: 1_000, state: 'pending' };
    const engine: WebSessionEngine = {
      convs: new Map([[1, { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set<number>() }]]),
      outbox: new Map([[pending.clientMsgId, pending]]),
      submit: () => Promise.resolve(true),
      retry: () => false,
    };
    const memory = { messages: new Map<string, StoredMessage>(), requests: new Map() };
    const fresh = createWebSessionApplication({ user: 'alice', server: 'localhost:7001', engine, clock: { next: () => '1' }, memory, connection: () => ({ state: 'online', node: 'cs-test' }), stop: () => {} });
    for (const m of sent) fresh.recordMessage(m);

    worker.emit(snapshotMessage(sent.slice(0, 205).map(view)));
    worker.emit({ type: 'delta', upsert: sent.slice(205, 255).map(view), remove: [] });
    worker.emit({ type: 'delta', upsert: [...sent.slice(255).map(view), pendingView('p1')], remove: [] });
    const expected = fresh.snapshot(1);
    expect(expected.messages).toHaveLength(MAX_SNAPSHOT_MESSAGES);
    expect(await api.snapshot(1)).toEqual(expected);
  });

  it('adds the stored react catalogue to the snapshot, keeps it across snapshots, and drops it on sign-out', async () => {
    const { worker, api } = setup();
    const reacts = [{ id: '00000000-0000-7000-8000-000000000001', key: 'like', name: 'Like', ownerId: null, rev: 1, deleted: false, stillMediaId: null }];
    worker.emit({ type: 'reacts', items: reacts });
    worker.emit(snapshotMessage([view(stored(1))]));
    expect((await api.snapshot()).reacts).toEqual(reacts);
    worker.emit({ type: 'status', state: 'off' });
    expect((await api.snapshot()).reacts).toBeUndefined();
  });

  it('draws a custom react still from the blob URL of the bytes the worker posted, and revokes it on a replace and on sign-out', () => {
    const made: string[] = [];
    const revoked: string[] = [];
    const worker = new FakeWorker();
    createWorkerChatApi(worker, createReactStillUrls({ createObjectURL: () => { made.push(`blob:${made.length}`); return made.at(-1)!; }, revokeObjectURL: (u) => revoked.push(u) }));
    const still = (id: string) => ({ mediaId: id, still: new Blob([Uint8Array.of(0x89, 0x50)]) });
    const row = (stillMediaId: string | null) => ({ id: 'r1', key: 'wave', name: 'wave', ownerId: 'bob', rev: 1, deleted: false, stillMediaId });
    worker.emit({ type: 'reactStills', items: [still('s1')] });
    worker.emit({ type: 'reacts', items: [row('s1')] });
    expect([made, revoked]).toEqual([['blob:0'], []]);
    // The replaced react has its new still: the old one's URL is gone.
    worker.emit({ type: 'reactStills', items: [still('s2')] });
    worker.emit({ type: 'reacts', items: [row('s2')] });
    expect([made, revoked]).toEqual([['blob:0', 'blob:1'], ['blob:0']]);
    worker.emit({ type: 'status', state: 'off' });
    expect(revoked).toEqual(['blob:0', 'blob:1']);
  });

  it('loaded() returns messages of every conversation, unsliced, including pending', () => {
    const { worker, api } = setup();
    const many = Array.from({ length: 305 }, (_, i) => view(stored(i + 1)));
    const other = [view(stored(1, 2)), view(stored(2, 2))];
    worker.emit({ type: 'snapshot', snapshot: head([], [1, 2]), byConv: { 1: many, 2: other } });
    worker.emit({ type: 'delta', upsert: [pendingView('p1', 'pending', 2)], remove: [] });
    const loaded = api.loaded();
    expect(loaded).toHaveLength(305 + 2 + 1);
    expect(loaded.map((m) => m.key)).toEqual(expect.arrayContaining(['1:1', '1:305', '2:2', 'p1']));
    expect(loaded.filter((m) => m.convId === 2)).toHaveLength(3);
  });

  it('loaded() keeps its identity until a message changes, and is empty after the session ends', () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    const first = api.loaded();
    expect(api.loaded()).toBe(first);
    worker.emit({ type: 'delta', upsert: [view(stored(2))], remove: [] });
    expect(api.loaded()).not.toBe(first);
    expect(api.loaded().map((m) => m.key)).toEqual(['1:1', '1:2']);
    worker.emit({ type: 'status', state: 'off' });
    expect(api.loaded()).toEqual([]);
  });

  it('updates a message in place when its state changes', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1)), pendingView('p1'), pendingView('p2')]));
    worker.emit({ type: 'delta', upsert: [pendingView('p1', 'failed')], remove: [] });
    const { messages } = await api.snapshot(1);
    expect(messages.map((m) => [m.key, m.state])).toEqual([['1:1', 'sent'], ['p1', 'failed'], ['p2', 'pending']]);
  });

  it('moves a pending message to the sent ones when the same key arrives sent', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1)), pendingView('p1')]));
    worker.emit({ type: 'delta', upsert: [{ ...view(stored(2)), key: 'p1', sender: 'alice' }, view(stored(3))], remove: [] });
    expect((await api.snapshot(1)).messages.map((m) => [m.key, m.state])).toEqual([['1:1', 'sent'], ['p1', 'sent'], ['1:3', 'sent']]);
  });

  it('keeps the request key of a send of mine, so the page can match the bubble it drew on Send', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([{ ...pendingView('p1'), requestKey: 'rk-1' }]));
    worker.emit({ type: 'delta', upsert: [{ ...view(stored(2)), key: 'p1', sender: 'alice', requestKey: 'rk-1' }], remove: [] });
    expect((await api.snapshot(1)).messages.map((m) => [m.key, m.state, m.requestKey])).toEqual([['p1', 'sent', 'rk-1']]);
  });

  it('drops removed keys', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1)), pendingView('p1')]));
    worker.emit({ type: 'delta', upsert: [], remove: ['p1', 'unknown'] });
    expect((await api.snapshot(1)).messages.map((m) => m.key)).toEqual(['1:1']);
  });

  it('applies a delta conversation list', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'delta', upsert: [view(stored(1, 7))], remove: [], conversations: [1, 7] });
    expect((await api.snapshot()).conversations).toEqual([1, 7]);
  });

  it('filters by conversation and a later snapshot replaces only the conversations it names', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1)), view(stored(2)), view(stored(1, 2))], [1, 2]));
    expect((await api.snapshot(2)).messages.map((m) => m.key)).toEqual(['2:1']);
    worker.emit({ type: 'snapshot', snapshot: head([view(stored(9))], [1, 2]), byConv: { 1: [view(stored(9))] } });
    expect((await api.snapshot()).messages.map((m) => m.key)).toEqual(['1:9', '2:1']);
  });

  it('snapshot() keeps the device from the worker\'s snapshot', async () => {
    const { worker, api } = setup();
    worker.emit({ type: 'snapshot', snapshot: { ...head([view(stored(1))]), device: 'web-abc' }, byConv: { 1: [view(stored(1))] } });
    expect(await api.snapshot()).toMatchObject({ device: 'web-abc' });
    worker.emit({ type: 'status', state: 'syncing', node: null });
    expect(await api.snapshot()).toMatchObject({ device: 'web-abc' });
  });

  it('follows status changes in state and node', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'status', state: 'syncing', node: null });
    expect(await api.snapshot(1)).toMatchObject({ state: 'syncing', node: null, user: 'alice' });
  });

  it('returns to the signed-out view when the worker reports off', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'status', state: 'off' });
    expect(await api.snapshot(1)).toEqual(SIGNED_OUT);
  });

  it('returns to the signed-out view with the session-ended notice when the account service ends the session', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'status', state: 'signedOut' });
    expect(await api.snapshot(1)).toEqual({ ...SIGNED_OUT, notice: SESSION_ENDED });
  });

  it('reports every status to subscribers, replays the latest one, and stops after unsubscribe', () => {
    const { worker, api } = setup();
    const seen: string[] = [];
    worker.emit({ type: 'status', state: 'elsewhere' });
    const off = api.onStatus((s) => seen.push(s.state));
    worker.emit({ type: 'status', state: 'online', node: 'cs' });
    off();
    worker.emit({ type: 'status', state: 'offline' });
    expect(seen).toEqual(['elsewhere', 'online']);
  });

  it('posts an action with an id and resolves the local view once the worker replies ok', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1))]));
    const action = { type: 'send', convId: 1, body: 'hi', clientMsgId: '1', ts: 1 } as const;
    const result = api.action(action, 1);
    expect(worker.posted).toHaveLength(1);
    const posted = worker.posted[0] as Extract<ToWorker, { type: 'action' }>;
    expect(posted).toMatchObject({ type: 'action', action, convId: 1 });
    worker.emit({ type: 'delta', upsert: [pendingView('p1')], remove: [] });
    worker.emit({ type: 'reply', id: posted.id, ok: true });
    expect((await result).messages.map((m) => m.key)).toEqual(['1:1', 'p1']);
  });

  it('rejects with the worker error when a reply is not ok', async () => {
    const { worker, api } = setup();
    const result = api.action({ type: 'retry', clientMsgId: 'p1' });
    const { id } = worker.posted[0] as Extract<ToWorker, { type: 'action' }>;
    worker.emit({ type: 'reply', id, ok: false, error: 'Nothing to retry.' });
    await expect(result).rejects.toThrow('Nothing to retry.');
  });

  it('gives each action its own id and ignores a reply nobody waits for', async () => {
    const { worker, api } = setup();
    const first = api.action({ type: 'retry', clientMsgId: 'a' });
    const second = api.action({ type: 'retry', clientMsgId: 'b' });
    const ids = worker.posted.map((m) => (m as Extract<ToWorker, { type: 'action' }>).id);
    expect(new Set(ids).size).toBe(2);
    worker.emit({ type: 'reply', id: 9999, ok: false, error: 'stray' });
    worker.emit({ type: 'reply', id: ids[1]!, ok: true });
    worker.emit({ type: 'reply', id: ids[0]!, ok: true });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it('attaches on configure and signs out without clearing local data', async () => {
    const { worker, api } = setup();
    await api.action({ type: 'configure', user: 'alice' });
    await api.action({ type: 'signOut' });
    expect(worker.posted).toEqual([
      { type: 'attach', user: 'alice' },
      { type: 'signOut', clearLocal: false },
    ]);
  });

  it('posts useHere', () => {
    const { worker, api } = setup();
    api.useHere();
    expect(worker.posted).toEqual([{ type: 'useHere' }]);
  });

  it('keeps the unread counts the worker posts, posts read, and forgets the counts on sign-out', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([]));
    worker.emit({ type: 'unread', counts: { 1: 3, 2: 1 } });
    expect((await api.snapshot()).unread).toEqual({ 1: 3, 2: 1 });
    api.markRead!(1);
    expect(worker.posted.at(-1)).toEqual({ type: 'read', convId: 1 });
    expect(ToWorker.safeParse({ type: 'read', convId: 1 }).success).toBe(true);
    worker.emit({ type: 'status', state: 'off' });
    expect((await api.snapshot()).unread).toBeUndefined();
  });

  it('keeps the reaction badge and the reaction line the worker posts with the counts', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([]));
    const last = { 1: { at: 1_700_000_000_000, by: 'alice', emoji: 'heart' } };
    const message = { type: 'unread', counts: { 1: 3 }, reactCounts: { 1: 2 }, reactLast: last } satisfies FromWorker;
    expect(FromWorker.safeParse(message).success).toBe(true);
    worker.emit(message);
    const snap = await api.snapshot();
    expect(snap.reactUnread).toEqual({ 1: 2 });
    expect(snap.reactLast).toEqual(last);
    // A later post without them (the badge cleared, no reaction) leaves none.
    worker.emit({ type: 'unread', counts: { 1: 3 } });
    expect((await api.snapshot()).reactLast).toEqual({});
  });

  it.each(['error', 'messageerror'] as const)('turns a worker %s into an error status and fails waiting actions', async (type) => {
    const { worker, api } = setup();
    const seen: Extract<FromWorker, { type: 'status' }>[] = [];
    api.onStatus((s) => seen.push(s));
    const waiting = api.action({ type: 'retry', clientMsgId: 'a' });
    worker.fail(type);
    expect(seen.at(-1)).toMatchObject({ type: 'status', state: 'error' });
    expect(seen.at(-1)?.message).toBeTruthy();
    await expect(waiting).rejects.toThrow();
  });

  it('ignores messages that do not parse', async () => {
    const { worker, api } = setup();
    const seen: unknown[] = [];
    api.onStatus((s) => seen.push(s));
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'delta', upsert: 'nope', remove: [] });
    worker.emit({ type: 'snapshot', snapshot: { state: 'weird' }, byConv: {} });
    worker.emit({ type: 'status', state: 'bogus' });
    worker.emit('hello');
    worker.emit(null);
    expect((await api.snapshot(1)).messages.map((m) => m.key)).toEqual(['1:1']);
    expect(seen).toEqual([]);
  });
  it('sendFile posts the File untouched, and the Worker schema accepts it', () => {
    const { worker, api } = setup();
    const file = new File([new Uint8Array([1, 2, 3])], 'photo.png');
    void api.action({ type: 'sendFile', convId: 1, body: '', clientMsgId: '1', ts: 1, file }, 1);
    const posted = worker.posted[0] as Extract<ToWorker, { type: 'action' }>;
    expect(posted.action).toMatchObject({ type: 'sendFile', convId: 1, body: '', clientMsgId: '1', ts: 1 });
    expect((posted.action as Extract<typeof posted.action, { type: 'sendFile' }>).file).toBe(file);
    const parsed = ToWorker.safeParse(posted);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.type === 'action' && parsed.data.action.type === 'sendFile' && parsed.data.action.file).toBe(file);
    expect(ToWorker.safeParse({ ...posted, action: { ...posted.action, file: 'not a file' } }).success).toBe(false);
    expect(ToWorker.safeParse({ ...posted, action: { ...posted.action, file: new Blob([]) } }).success).toBe(false);
  });

  it('accepts progress and an uploading message with its attachment', async () => {
    const { worker, api } = setup();
    const seen: Extract<FromWorker, { type: 'progress' }>[] = [];
    api.onProgress((p) => seen.push(p));
    const uploading: ChatViewMessage = { ...pendingView('p1'), state: 'uploading', attachment: { mediaId: null, name: 'photo.png', size: 3, kind: 'image' } };
    expect(FromWorker.safeParse({ type: 'delta', upsert: [uploading], remove: [] }).success).toBe(true);
    worker.emit(snapshotMessage([view(stored(1))]));
    worker.emit({ type: 'delta', upsert: [uploading], remove: [] });
    worker.emit({ type: 'progress', clientMsgId: 'p1', done: 2, total: 5 });
    expect((await api.snapshot(1)).messages.at(-1)).toEqual(uploading);
    expect(seen).toEqual([{ type: 'progress', clientMsgId: 'p1', done: 2, total: 5 }]);
  });
});

describe('worker chat api: reacts', () => {
  const reacts = (count: number) => ({ rows: [{ userId: 'bob', reactKey: 'heart', count }], pending: false, failed: false });

  it('carries each message\'s database set and its rev in a delta, and forgets them on sign-out', async () => {
    const { worker, api } = setup();
    worker.emit(snapshotMessage([view(stored(1)), view(stored(2))]));
    const changed: ChatViewMessage = { ...view(stored(2)), reacts: reacts(3), reactionRev: 7 };
    expect(FromWorker.safeParse({ type: 'delta', upsert: [changed], remove: [] }).success).toBe(true);
    worker.emit({ type: 'delta', upsert: [changed], remove: [] });
    const snap = await api.snapshot(1);
    expect(snap.messages.map((m) => [m.reacts, m.reactionRev])).toEqual([[undefined, undefined], [reacts(3), 7]]);
    expect(api.loaded().find((m) => m.seq === 2)?.reactionRev).toBe(7);

    worker.emit({ type: 'status', state: 'off' } satisfies FromWorker);
    worker.emit(snapshotMessage([view(stored(2))]));
    expect((await api.snapshot(1)).messages[0]!.reacts).toBeUndefined();
  });

  it('hands every reactEvent of the Worker to the page\'s lane, as it comes', () => {
    const { worker, api } = setup();
    const seen: unknown[] = [];
    const stop = api.onReact((e) => seen.push(e));
    const events: ReactEvent[] = [
      { type: 'ack', ack: { conv: 1, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 4 }] } },
      { type: 'reactsPulled', conv: 1, msgs: [{ msg: 2, rev: 4, rows: [{ userId: '', reactKey: 'heart', count: 1 }, { userId: 'alice', reactKey: 'heart', count: 1 }] }] },
      { type: 'reactsApplied', applied: [{ conv: 1, serverId: 2, rev: 4, added: ['heart'] }] },
      { type: 'caughtUp' },
      { type: 'messageAcked', clientMsgId: '1700000000001', serverId: 5 },
    ];
    for (const event of events) {
      expect(FromWorker.safeParse({ type: 'reactEvent', event }).success).toBe(true);
      expect(ReactEventWire.safeParse(event).success).toBe(true);
      worker.emit({ type: 'reactEvent', event } satisfies FromWorker);
    }
    expect(seen).toEqual(events);
    stop();
    worker.emit({ type: 'reactEvent', event: { type: 'caughtUp' } } satisfies FromWorker);
    expect(seen).toHaveLength(events.length);
  });

  it('zod refuses a saved event without a rev (the page could not order it)', () => {
    expect(FromWorker.safeParse({ type: 'reactEvent', event: { type: 'saved', convId: 1, serverId: 2, ops: [] } }).success).toBe(false);
  });

  it('sends a reactBatch action to the worker, which parses it (tap order and ids kept)', () => {
    const { worker, api } = setup();
    const ops = [
      { client_react_id: 'r1', msg: 2, op: 'add' as const, emoji: 'heart', effect: 'big' as const },
      { client_react_id: 'r2', msg: 2, op: 'clear' as const },
    ];
    void api.action({ type: 'reactBatch', convId: 1, ops }, 1);
    const posted = worker.posted.at(-1);
    expect(posted).toMatchObject({ type: 'action', action: { type: 'reactBatch', convId: 1, ops } });
    expect(ToWorker.safeParse(posted).success).toBe(true);
  });

  it('sends markReactionPlayed back to the worker (spec 5.6)', () => {
    const { worker, api } = setup();
    void api.action({ type: 'markReactionPlayed', convId: 1, seq: 1, rev: 4 }, 1);
    const posted = worker.posted.at(-1);
    expect(posted).toMatchObject({ type: 'action', action: { type: 'markReactionPlayed', convId: 1, seq: 1, rev: 4 } });
    // The worker's own parse (chat.worker.ts) accepts it.
    expect(ToWorker.safeParse(posted).success).toBe(true);
  });

  it('older asks the Worker for the page before a seq and keeps those rows past the snapshot limit', async () => {
    const { worker, api } = setup();
    const newest = Array.from({ length: MAX_SNAPSHOT_MESSAGES }, (_, i) => stored(i + 101));
    worker.emit(snapshotMessage(newest.map(view)));
    const pending = api.older!(1, 101);
    expect(worker.posted.at(-1)).toEqual({ type: 'older', id: 0, convId: 1, beforeSeq: 101 });
    worker.emit({ type: 'older', id: 0, convId: 1, messages: Array.from({ length: 50 }, (_, i) => view(stored(i + 51))), more: true });
    await expect(pending).resolves.toEqual({ more: true });
    const seqs = (await api.snapshot(1)).messages.map((m) => m.seq);
    expect(seqs[0]).toBe(51);
    expect(seqs).toHaveLength(MAX_SNAPSHOT_MESSAGES + 50);
    // A snapshot of that conversation (a fresh newest page) replaces it, older rows included.
    worker.emit(snapshotMessage(newest.slice(-50).map(view)));
    expect((await api.snapshot(1)).messages.map((m) => m.seq)[0]).toBe(MAX_SNAPSHOT_MESSAGES + 50 + 1);
  });

  it('older fails when the Worker answers with an error', async () => {
    const { worker, api } = setup();
    const pending = api.older!(1, 10);
    worker.emit({ type: 'reply', id: 0, ok: false, error: 'Not signed in.' });
    await expect(pending).rejects.toThrow('Not signed in.');
  });
});

describe('web worker and desktop IPC carry the same messages (v1/4)', () => {
  const events: ReactEvent[] = [
    { type: 'ack', ack: { conv: 1, ids: ['r1', 'r2'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 4 }], rejected: [{ client_react_id: 'r2', code: 'unknown_message' }] } },
    { type: 'ack', ack: { conv: 1, ids: ['r1'], status: 'RATE_LIMITED', retry_after_ms: 500 } },
    { type: 'ack', ack: { conv: 1, ids: ['r1'], status: 'RETRY' } },
    { type: 'reactsApplied', applied: [{ conv: 1, serverId: 2, rev: 4, added: ['heart'], effect: 'big' }, { conv: 1, serverId: 3, rev: 2, added: [] }] },
    { type: 'caughtUp' },
    { type: 'messageAcked', clientMsgId: 'c1', serverId: 9 },
  ];
  const ops = [
    { client_react_id: 'r1', msg: 2, op: 'add' as const, emoji: 'heart', effect: 'big' as const },
    { client_react_id: 'r2', msg: 2, op: 'clear' as const },
    { client_react_id: 'r3', msg: 2, op: 'clear' as const, emoji: 'heart' },
  ];

  it('every ReactEvent parses in both the Worker protocol and the IPC wire, to the same value', () => {
    for (const event of events) {
      const worker = FromWorker.safeParse({ type: 'reactEvent', event });
      const ipc = ReactEventWire.safeParse(event);
      expect(worker.success).toBe(true);
      expect(ipc.success).toBe(true);
      expect(ipc.data).toEqual(event);
      expect(worker.success && worker.data.type === 'reactEvent' ? worker.data.event : null).toEqual(event);
    }
  });

  it('a clear\'s amount hint is accepted by both, and a negative one is refused by both', () => {
    const clear = (amount: number) => [{ client_react_id: 'r1', msg: 2, op: 'clear' as const, emoji: 'heart', amount }];
    for (const [amount, accepted] of [[3, true], [0, true], [-1, false]] as const) {
      expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactBatch', convId: 1, ops: clear(amount) } }).success, `worker ${amount}`).toBe(accepted);
      expect(chatReactBatch.request.safeParse({ convId: 1, ops: clear(amount) }).success, `ipc ${amount}`).toBe(accepted);
    }
  });

  it('a REACT batch is accepted or refused alike by both, with no item cap', () => {
    expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactBatch', convId: 1, ops } }).success).toBe(true);
    expect(chatReactBatch.request.safeParse({ convId: 1, ops }).success).toBe(true);
    const many = Array.from({ length: 300 }, (_, i) => ({ ...ops[0]!, client_react_id: `r${i}` }));
    expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactBatch', convId: 1, ops: many } }).success).toBe(true);
    expect(chatReactBatch.request.safeParse({ convId: 1, ops: many }).success).toBe(true);
    expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactBatch', convId: 1, ops: [] } }).success).toBe(false);
    expect(chatReactBatch.request.safeParse({ convId: 1, ops: [] }).success).toBe(false);
    // An add without a react names nothing: both refuse it ("clear" may leave the emoji out).
    const bare = [{ client_react_id: 'r9', msg: 2, op: 'add' as const }];
    expect(chatReactBatch.request.safeParse({ convId: 1, ops: bare }).success).toBe(false);
    expect(ToWorker.safeParse({ type: 'action', id: 1, action: { type: 'reactBatch', convId: 1, ops: bare } }).success).toBe(false);
  });
});

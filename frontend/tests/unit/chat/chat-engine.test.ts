import { describe, expect, it, vi } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import type { SendStageFields } from '../../../src/chat/application/chat-engine';
import type { StoredMessage } from '../../../src/shared/ipc/dal';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { parseInbound } from '../../../src/chat/adapters/server/protocol';
import { DELIVERED_BATCH_MS } from '../../../src/chat/application/engine';

const msg = (conv_id: number, seq: number, sender = 'alice') => ({
  conv_id,
  server_id: seq,
  server_msg_id: `s-${conv_id}-${seq}`,
  sender,
  body: `m${seq}`,
  ts: 1_700_000_000_000 + seq,
});

function setup() {
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const persisted: StoredMessage[] = [];
  const phases: string[] = [];
  const changed: number[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const stages: [string, string, SendStageFields][] = [];
  const engine = createEngine({
    stage: (entry, stage, fields) => stages.push([entry.clientMsgId, stage, fields]),
    user: 'bob',
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
    send: (type, payload) => sent.push({ type, payload: payload as Record<string, unknown> }),
    persistMessage: (m) => persisted.push(m),
    persistState: () => undefined,
    changed: (c) => changed.push(c),
    phase: (p) => phases.push(p),
  });
  const types = () => sent.map((s) => s.type);
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
  };
  return { engine, sent, persisted, phases, changed, types, timers, fire, stages };
}

function online(t: ReturnType<typeof setup>) {
  t.engine.onConnected();
  t.engine.handle(FrameType.InboxResult, { items: [] });
  t.sent.length = 0;
}

describe('chat engine: connect and catch up', () => {
  it('asks for the inbox, SYNCs only conversations behind, and goes online when all answers are in', () => {
    const t = setup();
    t.engine.onConnected();
    expect(t.types()).toEqual([FrameType.Inbox]);
    t.engine.handle(FrameType.InboxResult, {
      items: [
        { conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 },
        { conv_id: 2, last_seq: 0, read_seq: 0, unread: 0 },
      ],
    });
    expect(t.sent.slice(1)).toEqual([{ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 0 } }]);
    expect(t.phases).toEqual(['syncing']);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 1), msg(1, 2)] });
    expect(t.engine.convs.get(1)!.cursor).toBe(2);
    expect(t.phases).toEqual(['syncing', 'online']);
  });

  it('pages a long history 200 at a time, from the new cursor', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 250, read_seq: 0, unread: 250 }] });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: Array.from({ length: 200 }, (_, i) => msg(1, i + 1)) });
    expect(t.sent.at(-1)).toEqual({ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 200 } });
    expect(t.phases.at(-1)).toBe('syncing');
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: Array.from({ length: 50 }, (_, i) => msg(1, i + 201)) });
    expect(t.engine.convs.get(1)!.cursor).toBe(250);
    expect(t.phases.at(-1)).toBe('online');
  });
});

describe('chat engine: DELIVER', () => {
  it('stores the next message and advances the cursor', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    expect(t.engine.convs.get(1)!.cursor).toBe(1);
    expect(t.sent).toEqual([]);
    expect(t.changed).toContain(1);
  });

  it('keeps a message after a gap, holds the cursor, and SYNCs from the cursor once', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 4));
    t.engine.handle(FrameType.Deliver, msg(1, 5));
    expect(t.engine.convs.get(1)!.cursor).toBe(1);
    expect(t.sent).toEqual([{ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 1 } }]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 2), msg(1, 3), msg(1, 4), msg(1, 5)] });
    expect(t.engine.convs.get(1)!.cursor).toBe(5);
    expect(t.persisted.map((m) => m.serverId)).toEqual([1, 4, 5, 2, 3]);
  });

  it('drops a duplicate delivery without persisting or announcing it', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.changed.length = 0;
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    expect(t.persisted).toHaveLength(1);
    expect(t.changed).toEqual([]);
  });
});

describe('chat engine: reaction baseline', () => {
  it('a delivered or synced message carries its reaction_revision as reactionRev; one without it has none', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, { ...msg(1, 1), reaction_revision: '4' });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [{ ...msg(1, 2), reaction_revision: '9' }, msg(1, 3)] });
    expect(t.persisted.map((m) => [m.serverId, m.reactionRev])).toEqual([[1, 4], [2, 9], [3, undefined]]);
  });

  it('my own sent message, stored at its ACK, has no reactionRev (its played revision starts at 0)', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 });
    t.engine.handle(FrameType.Ack, { client_msg_id: 'c-1', server_msg_id: 's', conv_id: 1, server_id: 1, ts: 5 });
    expect(t.persisted).toHaveLength(1);
    expect(t.persisted[0]).not.toHaveProperty('reactionRev');
  });
});

describe('chat engine: memory above a hole', () => {
  it('holds at most the seqs above a hole in memory and drops them once the cursor passes', () => {
    const t = setup();
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    t.engine.handle(FrameType.Deliver, msg(1, 4));
    const beforeSync = t.engine.convs.get(1)!;
    expect(beforeSync.cursor).toBe(0);
    expect([...beforeSync.above].sort()).toEqual([3, 4]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1), msg(1, 2)] });
    expect(beforeSync.cursor).toBe(0);
    const afterSync = t.engine.convs.get(1)!;
    expect(afterSync.cursor).toBe(4);
    expect(afterSync.above.size).toBe(0);
    expect(t.persisted.map((m) => m.serverId)).toEqual([3, 4, 1, 2]);
  });
});

describe('chat engine: sending', () => {
  const entry = { clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 };

  it('sends at once when online and stores its own message at the ACKed seq', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(entry);
    expect(t.sent).toEqual([{ type: FrameType.Send, payload: { conv_id: 1, client_msg_id: 'c-1', body: 'hi', dev_seq: 1, inc: expect.any(String) } }]);
    t.engine.handle(FrameType.Ack, { client_msg_id: 'c-1', server_msg_id: 's', conv_id: 1, server_id: 1, ts: 5 });
    expect(t.engine.outbox.size).toBe(0);
    expect(t.persisted).toMatchObject([{ serverId: 1, sender: 'bob', body: 'hi', clientMsgId: 'c-1' }]);
  });

  it('an ACK beyond the cursor triggers a SYNC for what it skipped', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(entry);
    t.sent.length = 0;
    t.engine.handle(FrameType.Ack, { client_msg_id: 'c-1', server_msg_id: 's', conv_id: 1, server_id: 3, ts: 5 });
    expect(t.sent).toEqual([{ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 0 } }]);
  });

  it('holds a message queued offline and resends it only after catching up', () => {
    const t = setup();
    void t.engine.queueSend(entry);
    expect(t.sent).toEqual([]);
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 1, read_seq: 0, unread: 1 }] });
    expect(t.types()).toEqual([FrameType.Inbox, FrameType.Sync]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 1)] });
    expect(t.types()).toEqual([FrameType.Inbox, FrameType.Sync, FrameType.Send]);
  });

  it('marks an entry failed on forbidden', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(entry);
    t.engine.handle(FrameType.Error, { code: 'forbidden', ref: 'c-1' });
    expect(t.engine.outbox.get('c-1')!.state).toBe('failed');
  });

  it('resends every pending entry after a reconnect, with the same client_msg_id', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(entry);
    t.engine.onDisconnected();
    t.sent.length = 0;
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [] });
    expect(t.sent.filter((s) => s.type === FrameType.Send).map((s) => s.payload.client_msg_id)).toEqual(['c-1']);
  });
});

describe('chat engine: read', () => {
  it('moves the read seq up to the cursor, sends READ once, never moves it down', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 2));
    t.sent.length = 0;
    expect(t.engine.markRead(1)).toBe(2);
    expect(t.engine.markRead(1)).toBe(2);
    expect(t.sent).toEqual([{ type: FrameType.Read, payload: { conv_id: 1, up_to_seq: 2 } }]);
  });
});

describe('chat engine: parallel send (dev_seq within one incarnation)', () => {
  const a = { clientMsgId: 'a', convId: 1, body: 'A', ts: 1 };
  const b = { clientMsgId: 'b', convId: 1, body: 'B', ts: 2 };
  const c = { clientMsgId: 'c', convId: 1, body: 'C', ts: 3 };
  const other = { clientMsgId: 'o', convId: 2, body: 'O', ts: 4 };
  const sendFrames = (t: ReturnType<typeof setup>) => t.sent.filter((f) => f.type === FrameType.Send).map((f) => f.payload);
  const sends = (t: ReturnType<typeof setup>) => sendFrames(t).map((p) => `${String(p.client_msg_id)}#${String(p.dev_seq)}`);
  const ack = (t: ReturnType<typeof setup>, id: string, conv: number, seq: number) =>
    t.engine.handle(FrameType.Ack, { client_msg_id: id, server_msg_id: `s${seq}`, conv_id: conv, server_id: seq, ts: seq });

  it('sends every queued message of a conversation at once, numbered 1, 2, 3 within one incarnation', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    void t.engine.queueSend(c);
    expect(sends(t)).toEqual(['a#1', 'b#2', 'c#3']);
    const incs = new Set(sendFrames(t).map((p) => p.inc));
    expect(incs.size).toBe(1);
    expect([...incs][0]).toMatch(/^.{1,64}$/);
    ack(t, 'a', 1, 1);
    ack(t, 'b', 1, 2);
    ack(t, 'c', 1, 3);
    expect(t.persisted.map((m) => m.body)).toEqual(['A', 'B', 'C']);
  });

  it('numbers each conversation on its own', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    void t.engine.queueSend(other);
    expect(sends(t)).toEqual(['a#1', 'b#2', 'o#1']);
  });

  it('on ERROR retry resends the whole window in order after one jittered delay, same ids and numbers (go-back-N)', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    t.engine.handle(FrameType.Error, { code: 'retry', ref: 'a' });
    t.engine.handle(FrameType.Error, { code: 'out_of_order', ref: 'b', expect: 1 });
    expect(t.engine.outbox.get('a')!.state).toBe('pending');
    expect(t.timers.filter((x) => !x.cancelled).map((x) => x.ms)).toEqual([500]);
    t.fire();
    expect(sends(t)).toEqual(['a#1', 'b#2', 'a#1', 'b#2']);
    ack(t, 'a', 1, 1);
    ack(t, 'b', 1, 2);
    expect(t.engine.outbox.size).toBe(0);
  });

  it('out_of_order (expect n) resends from n: what was ACKed is not sent again', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    void t.engine.queueSend(c);
    ack(t, 'a', 1, 1);
    t.engine.handle(FrameType.Error, { code: 'out_of_order', ref: 'c', expect: 2 });
    t.fire();
    expect(sends(t)).toEqual(['a#1', 'b#2', 'c#3', 'b#2', 'c#3']);
  });

  it('rate_limited is a wait, not a failure', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    t.engine.handle(FrameType.Error, { code: 'rate_limited', ref: 'a', retry_after_ms: 50 });
    expect(t.engine.outbox.get('a')!.state).toBe('pending');
    t.fire();
    expect(sends(t)).toEqual(['a#1', 'a#1']);
  });

  it('a final failure renumbers what is still in flight under a new incarnation, so it never waits on a gap', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    void t.engine.queueSend(c);
    const firstInc = sendFrames(t)[0]!.inc;
    t.engine.handle(FrameType.Error, { code: 'forbidden', ref: 'a' });
    expect(t.engine.outbox.get('a')!.state).toBe('failed');
    const resent = sendFrames(t).slice(3);
    expect(resent.map((p) => `${String(p.client_msg_id)}#${String(p.dev_seq)}`)).toEqual(['b#1', 'c#2']);
    expect(resent.every((p) => p.inc !== firstInc && p.inc === resent[0]!.inc)).toBe(true);
  });

  it('after a reconnect the window goes out again in order with the same numbers', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(a);
    void t.engine.queueSend(b);
    t.engine.handle(FrameType.Error, { code: 'retry', ref: 'a' });
    t.engine.onDisconnected();
    t.fire();
    expect(sends(t)).toEqual(['a#1', 'b#2']);
    t.sent.length = 0;
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [] });
    expect(sends(t)).toEqual(['a#1', 'b#2']);
  });

  it('keeps at most 8 in flight per conversation; the rest go as ACKs come back', () => {
    const t = setup();
    online(t);
    for (let i = 1; i <= 10; i += 1) void t.engine.queueSend({ clientMsgId: `m${i}`, convId: 1, body: `M${i}`, ts: i });
    expect(sends(t)).toHaveLength(8);
    ack(t, 'm1', 1, 1);
    expect(sends(t).at(-1)).toBe('m9#9');
  });
});

describe('chat engine: send before the outbox save (proposal, send flow and cases 1-3)', () => {
  const a = { clientMsgId: 'a', convId: 1, body: 'A', ts: 1 };
  const b = { clientMsgId: 'b', convId: 1, body: 'B', ts: 2 };

  /** An engine whose saves finish only when the test says so. */
  function slowDisk() {
    const saves: ((ok: boolean) => void)[] = [];
    const sent: { type: number; payload: Record<string, unknown> }[] = [];
    const log: string[] = [];
    const engine = createEngine({
      user: 'bob', random: () => 0.5, schedule: () => () => undefined,
      send: (type, payload) => {
        sent.push({ type, payload: payload as Record<string, unknown> });
        if (type === FrameType.Send) log.push(`send ${String((payload as { client_msg_id: string }).client_msg_id)}`);
      },
      persistMessage: () => undefined, phase: () => undefined,
      changed: (c) => log.push(`draw ${c}`),
      persistState: () => { log.push('save'); return new Promise<boolean>((resolve) => saves.push(resolve)); },
    });
    const sendIds = () => sent.filter((f) => f.type === FrameType.Send).map((f) => f.payload.client_msg_id);
    // Going online saves too; those saves are not the ones a test finishes.
    const goOnline = () => {
      engine.onConnected();
      engine.handle(FrameType.InboxResult, { items: [] });
      for (const save of saves.splice(0)) save(true);
      log.length = 0;
    };
    return { engine, saves, sent, log, sendIds, goOnline };
  }

  it('normal send: the bubble is drawn, the save starts and SEND goes out, without waiting for the disk or earlier ACKs', async () => {
    const t = slowDisk();
    t.goOnline();
    const qa = t.engine.queueSend(a);
    const qb = t.engine.queueSend(b);
    expect(t.sendIds()).toEqual(['a', 'b']);
    expect(t.log).toEqual(['save', 'draw 1', 'send a', 'save', 'draw 1', 'send b']);
    for (const save of t.saves) save(true);
    expect(await Promise.all([qa, qb])).toEqual([true, true]);
    expect(t.engine.notSaved('a')).toBe(false);
  });

  it('case 1, local database dies: the send is already out, the row stays in memory as sending and is stored on ACK', async () => {
    const t = slowDisk();
    t.goOnline();
    const qa = t.engine.queueSend(a);
    t.saves[0]!(false);
    expect(await qa).toBe(true);
    expect(t.sendIds()).toEqual(['a']);
    expect(t.engine.outbox.get('a')?.state).toBe('pending');
    expect(t.engine.notSaved('a')).toBe(true);
    t.engine.handle(FrameType.Ack, { client_msg_id: 'a', server_msg_id: 's1', conv_id: 1, server_id: 1, ts: 1 });
    expect(t.engine.outbox.has('a')).toBe(false);
    expect(t.engine.notSaved('a')).toBe(false);
    expect(t.engine.convs.get(1)?.cursor).toBe(1);
  });

  it('case 3, both die: the row is kept in memory, marked not saved, and sent with the same id after reconnect and catch-up', async () => {
    const t = slowDisk();
    const qa = t.engine.queueSend(a);
    t.saves[0]!(false);
    expect(await qa).toBe(true);
    expect(t.sendIds()).toEqual([]);
    expect(t.engine.notSaved('a')).toBe(true);
    t.goOnline();
    expect(t.sendIds()).toEqual(['a']);
  });

  it('a later save that succeeds covers a row an earlier save lost', async () => {
    const t = slowDisk();
    t.goOnline();
    const qa = t.engine.queueSend(a);
    t.saves[0]!(false);
    await qa;
    const qb = t.engine.queueSend(b);
    t.saves[1]!(true);
    await qb;
    expect(t.engine.notSaved('a')).toBe(false);
  });

  it('a resend of the same id while its save runs sends nothing twice', async () => {
    const t = slowDisk();
    t.goOnline();
    const first = t.engine.queueSend(a);
    const again = t.engine.queueSend(a);
    for (const save of t.saves) save(true);
    expect(await Promise.all([first, again])).toEqual([true, true]);
    expect(t.sendIds()).toEqual(['a']);
  });

  it('an attachment still waits for its own save: its upload resumes from the saved file path', async () => {
    const t = slowDisk();
    t.goOnline();
    const photo = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: 's1', name: 'p.png', size: 3, mime: 'image/png', mediaId: '00000000-0000-4000-8000-000000000001' } };
    const qp = t.engine.queueSend(photo as never);
    const qb = t.engine.queueSend(b);
    expect(t.sendIds()).toEqual([]); // b waits behind the photo, so order holds
    for (const save of t.saves) save(true);
    await Promise.all([qp, qb]);
    expect(t.sendIds()).toEqual(['p', 'b']);
  });

  it('an attachment whose save fails is not admitted, as before', async () => {
    const t = slowDisk();
    t.goOnline();
    const photo = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: 's1', name: 'p.png', size: 3, mime: 'image/png', mediaId: '00000000-0000-4000-8000-000000000001' } };
    const qp = t.engine.queueSend(photo as never);
    t.saves[0]!(false);
    expect(await qp).toBe(false);
    expect(t.sendIds()).toEqual([]);
  });
});

describe('chat engine: review fixes', () => {
  const sends = (t: ReturnType<typeof setup>) => t.sent.filter((f) => f.type === FrameType.Send).map((f) => f.payload.client_msg_id);

  it('a ref-less ERROR during catch-up (a failed SYNC or INBOX) restarts catch-up after a backoff', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 }] });
    t.sent.length = 0;
    t.engine.handle(FrameType.Error, { code: 'retry' });
    expect(t.sent).toEqual([]);
    expect(t.timers).toHaveLength(1);
    t.fire();
    expect(t.types()).toEqual([FrameType.Inbox]);
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 }] });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 1), msg(1, 2)] });
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a forbidden SYNC (ERROR with conv_id, no ref) ends that conversation\'s catch-up instead of restarting it for ever', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, {
      items: [
        { conv_id: 1, last_seq: 3, read_seq: 0, unread: 3 },
        { conv_id: 2, last_seq: 1, read_seq: 0, unread: 1 },
      ],
    });
    t.engine.handle(FrameType.SyncResult, { conv_id: 2, from_seq: 0, messages: [msg(2, 1)] });
    t.sent.length = 0;
    const frame = parseInbound(FrameType.Error, { code: 'forbidden', message: '', conv_id: 1 });
    if (frame === null || frame === 'invalid') throw new Error('the real ERROR frame must parse');
    t.engine.handle(...frame);
    // No catch-up retry: the one timer is the DELIVERED batch for conversation 2's message.
    expect(t.timers.map((x) => x.ms)).toEqual([DELIVERED_BATCH_MS]);
    expect(t.sent).toEqual([]);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a forbidden SYNC leaves the outbox alone: B resends once caught up, A\'s refused SEND fails for good', () => {
    const t = setup();
    t.engine.onConnected();
    void t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    void t.engine.queueSend({ clientMsgId: 'b', convId: 2, body: 'B', ts: 2 });
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 3, read_seq: 0, unread: 3 }] });
    expect(sends(t)).toEqual([]);
    t.engine.handle(FrameType.Error, { code: 'forbidden', conv_id: 1 });
    expect(t.timers).toEqual([]);
    expect(t.phases.at(-1)).toBe('online');
    expect(sends(t).sort()).toEqual(['a', 'b']);
    t.engine.handle(FrameType.Error, { code: 'forbidden', ref: 'a' });
    expect(t.engine.outbox.get('a')?.state).toBe('failed');
    expect(t.timers).toEqual([]);
    t.engine.handle(FrameType.Ack, { client_msg_id: 'b', server_msg_id: 's', conv_id: 2, server_id: 1, ts: 5 });
    expect(sends(t).sort()).toEqual(['a', 'b']);
    expect(t.engine.outbox.has('b')).toBe(false);
  });

  it('a retry SYNC error that names its conversation still restarts catch-up', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 }] });
    t.engine.handle(FrameType.Error, { code: 'retry', conv_id: 1 });
    expect(t.timers).toHaveLength(1);
    expect(t.phases.at(-1)).toBe('syncing');
  });

  it('coalesces simultaneous catch-up failures into one retry round', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: Array.from({ length: 8 }, (_, i) => ({ conv_id: i + 1, last_seq: 1, read_seq: 0, unread: 1 })) });
    for (let i = 0; i < 8; i++) t.engine.handle(FrameType.Error, { code: 'retry', conv_id: i + 1 });
    expect(t.timers.filter((x) => !x.cancelled).map((x) => x.ms)).toEqual([500]);
    t.sent.length = 0;
    t.fire();
    expect(t.types()).toEqual([FrameType.Inbox]);
  });

  it('starts the catch-up retry budget over after a page makes progress', () => {
    const t = setup();
    t.engine.onConnected();
    const items = [{ conv_id: 1, last_seq: 2, read_seq: 0, unread: 2 }];
    for (let i = 0; i < 4; i++) {
      t.engine.handle(FrameType.InboxResult, { items });
      t.engine.handle(FrameType.Error, { code: 'retry', conv_id: 1 });
      t.fire();
    }
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1)] });
    t.engine.handle(FrameType.Error, { code: 'retry', conv_id: 1 });
    expect(t.timers.at(-1)?.ms).toBe(500);
  });

  it('a ref-less ERROR while online (a failed READ) does not disturb anything', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Error, { code: 'retry' });
    expect(t.timers).toEqual([]);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a retry timer that fires during a gap resync does not wedge the conversation', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.engine.handle(FrameType.Error, { code: 'retry', ref: 'a' });
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    t.fire();
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 1), msg(1, 2), msg(1, 3)] });
    expect(sends(t)).toEqual(['a', 'a']);
  });

  it('queuing the same client_msg_id twice sends it once', () => {
    const t = setup();
    online(t);
    const e = { clientMsgId: 'a', convId: 1, body: 'A', ts: 1 };
    void t.engine.queueSend(e);
    void t.engine.queueSend(e);
    expect(sends(t)).toEqual(['a']);
    expect(t.engine.outbox.size).toBe(1);
  });

  it('its own messages are read: an ACK and a DELIVER from its other device move readSeq up', () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.engine.handle(FrameType.Ack, { client_msg_id: 'a', server_msg_id: 's1', conv_id: 1, server_id: 1, ts: 1 });
    expect(t.engine.convs.get(1)!.readSeq).toBe(1);
    t.engine.handle(FrameType.Deliver, { ...msg(1, 2), sender: 'bob' });
    expect(t.engine.convs.get(1)!.readSeq).toBe(2);
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    expect(t.engine.convs.get(1)!.readSeq).toBe(2);
  });
});

describe('send stages', () => {
  it('reports saved, transmit and acked for a message that goes through', async () => {
    const t = setup();
    online(t);
    await t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'hi', ts: 1 });
    t.engine.handle(FrameType.Ack, { client_msg_id: 'a', server_msg_id: 's', conv_id: 1, server_id: 7, ts: 2 });
    expect(t.stages).toEqual([
      ['a', 'transmit', { convId: 1, attempt: 0 }],
      ['a', 'saved', { convId: 1 }],
      ['a', 'acked', { convId: 1, seq: 7 }],
    ]);
  });

  it('numbers each resend after a retry answer, and reports a refusal as failed', async () => {
    const t = setup();
    online(t);
    await t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'hi', ts: 1 });
    t.engine.handle(FrameType.Error, { code: 'retry', ref: 'a' });
    t.fire();
    t.engine.handle(FrameType.Error, { code: 'forbidden', ref: 'a' });
    expect(t.stages.filter(([, stage]) => stage !== 'saved')).toEqual([
      ['a', 'transmit', { convId: 1, attempt: 0 }],
      ['a', 'retry', { convId: 1, attempt: 1, code: 'retry' }],
      ['a', 'transmit', { convId: 1, attempt: 1 }],
      ['a', 'failed', { convId: 1, code: 'forbidden' }],
    ]);
  });

  it('keeps raw rejection codes off the next message transmit stage', async () => {
    const t = setup();
    online(t);
    await t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'first', ts: 1 });
    await t.engine.queueSend({ clientMsgId: 'b', convId: 1, body: 'second', ts: 2 });
    t.engine.handle(FrameType.Error, { code: 'forbidden', ref: 'a' });
    expect(t.stages.slice(-2)).toEqual([
      ['a', 'failed', { convId: 1, code: 'forbidden' }],
      ['b', 'transmit', { convId: 1, attempt: 0 }],
    ]);
  });
});

describe('chat engine: holes in the server Log (C1)', () => {
  const page = (conv: number, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(conv, from + i));

  it('skips a hole when a SYNC page answering the current cursor starts past cursor+1', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 300, read_seq: 0, unread: 300 }] });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: page(1, 1, 10) });
    expect(t.engine.convs.get(1)!.cursor).toBe(10);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 10, messages: page(1, 12, 211) });
    expect(t.engine.convs.get(1)!.cursor).toBe(211);
    expect(t.sent.at(-1)).toEqual({ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 211 } });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 211, messages: page(1, 212, 300) });
    expect(t.engine.convs.get(1)!.cursor).toBe(300);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a SyncResult that skips a proven-absent hole persists state, so a reload lists the rows above it', () => {
    const persistState = vi.fn();
    const engine = createEngine({
      user: 'bob',
      send: () => undefined,
      persistMessage: () => undefined,
      persistState,
      changed: () => undefined,
      phase: () => undefined,
    });
    engine.onConnected();
    engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 5, read_seq: 0, unread: 5 }] });
    persistState.mockClear();
    engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 4), msg(1, 5)] });
    expect(persistState).toHaveBeenCalled();
  });

  it('a contiguous SyncResult page adds no persistState call', () => {
    const persistState = vi.fn();
    const engine = createEngine({
      user: 'bob',
      send: () => undefined,
      persistMessage: () => undefined,
      persistState,
      changed: () => undefined,
      phase: () => undefined,
    });
    engine.onConnected();
    engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 5, read_seq: 0, unread: 5 }] });
    persistState.mockClear();
    engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1), msg(1, 2)] });
    expect(persistState).not.toHaveBeenCalled();
  });

  it('reports the skipped range', () => {
    const skipped: [number, number, number][] = [];
    const engine = createEngine({
      user: 'bob',
      send: () => undefined,
      persistMessage: () => undefined,
      persistState: () => undefined,
      changed: () => undefined,
      phase: () => undefined,
      skipped: (convId, from, to) => skipped.push([convId, from, to]),
    });
    engine.onConnected();
    engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 5, read_seq: 0, unread: 5 }] });
    engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 4), msg(1, 5)] });
    expect(skipped).toEqual([[1, 1, 3]]);
  });

  it('a page answering the current cursor is a contiguous slice of the Log, so holes inside it are skipped too', () => {
    const skipped: [number, number, number][] = [];
    const sent: number[] = [];
    const engine = createEngine({
      user: 'bob',
      send: (type) => void sent.push(type),
      persistMessage: () => undefined,
      persistState: () => undefined,
      changed: () => undefined,
      phase: () => undefined,
      skipped: (convId, from, to) => skipped.push([convId, from, to]),
    });
    engine.onConnected();
    engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 9, read_seq: 0, unread: 9 }] });
    engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 1), msg(1, 2), msg(1, 5), msg(1, 9)] });
    expect(engine.convs.get(1)!.cursor).toBe(9);
    expect(skipped).toEqual([
      [1, 3, 4],
      [1, 6, 8],
    ]);
    expect(sent.filter((t) => t === FrameType.Sync)).toHaveLength(1);
  });

  it('sweeps messages already held above the hole once it is skipped', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    t.engine.handle(FrameType.Deliver, msg(1, 4));
    expect(t.engine.convs.get(1)!.cursor).toBe(1);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 1, messages: [msg(1, 3), msg(1, 4)] });
    expect(t.engine.convs.get(1)!.cursor).toBe(4);
    expect(t.persisted.map((m) => m.serverId)).toEqual([1, 3, 4]);
  });

  it('does not skip on a stale answer to an older cursor', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 1));
    t.engine.handle(FrameType.Deliver, msg(1, 5));
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: [msg(1, 3)] });
    expect(t.engine.convs.get(1)!.cursor).toBe(1);
  });

  it('does not skip when the server does not echo from_seq', () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.Deliver, msg(1, 3));
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: [msg(1, 3)] });
    expect(t.engine.convs.get(1)!.cursor).toBe(0);
  });

  it('a full page that moves nothing is not asked for again', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 500, read_seq: 0, unread: 500 }] });
    const syncs = () => t.sent.filter((s) => s.type === FrameType.Sync).length;
    const before = syncs();
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, messages: page(1, 2, 201) });
    expect(t.engine.convs.get(1)!.cursor).toBe(0);
    expect(syncs()).toBe(before);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('asks again after a short page that made progress while newer seqs are known', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 20, read_seq: 0, unread: 20 }] });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 0, messages: page(1, 1, 5) });
    expect(t.sent.at(-1)).toEqual({ type: FrameType.Sync, payload: { conv_id: 1, from_seq: 5 } });
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 5, messages: [] });
    expect(t.sent.filter((s) => s.type === FrameType.Sync)).toHaveLength(2);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('terminates on a server that keeps answering with a hole it never fills', () => {
    const t = setup();
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 1000, read_seq: 0, unread: 1000 }] });
    let rounds = 0;
    while (rounds < 50) {
      const last = t.sent.at(-1);
      if (last?.type !== FrameType.Sync) break;
      const from = last.payload.from_seq as number;
      t.sent.length = 0;
      rounds += 1;
      const start = from + 3;
      t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: from, messages: start > 1000 ? [] : page(1, start, Math.min(1000, start + 199)) });
    }
    expect(rounds).toBeLessThan(50);
    expect(t.engine.convs.get(1)!.cursor).toBe(1000);
  });
});

describe('chat engine: read receipts made offline (C3)', () => {
  it('sends READ after reconnecting for a conversation read past what the server knows', () => {
    const t = setup();
    online(t);
    for (let s = 1; s <= 40; s++) t.engine.handle(FrameType.Deliver, msg(1, s));
    t.engine.onDisconnected();
    t.sent.length = 0;
    expect(t.engine.markRead(1)).toBe(40);
    expect(t.sent).toEqual([]);
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 40, read_seq: 30, unread: 10 }] });
    expect(t.sent).toContainEqual({ type: FrameType.Read, payload: { conv_id: 1, up_to_seq: 40 } });
  });

  it('holds those READs until catch-up is done, so a refused READ cannot restart it (final review #4)', () => {
    const t = setup();
    online(t);
    for (let s = 1; s <= 5; s++) t.engine.handle(FrameType.Deliver, msg(1, s));
    t.engine.onDisconnected();
    t.engine.markRead(1);
    t.sent.length = 0;
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 7, read_seq: 2, unread: 5 }] });
    expect(t.types()).toEqual([FrameType.Inbox, FrameType.Sync]);
    t.engine.handle(FrameType.SyncResult, { conv_id: 1, from_seq: 5, messages: [msg(1, 6), msg(1, 7)] });
    expect(t.sent.at(-1)).toEqual({ type: FrameType.Read, payload: { conv_id: 1, up_to_seq: 5 } });
    expect(t.phases.at(-1)).toBe('online');
  });

  it('sends no READ when the server is already as far', () => {
    const t = setup();
    online(t);
    for (let s = 1; s <= 3; s++) t.engine.handle(FrameType.Deliver, msg(1, s));
    t.engine.markRead(1);
    t.engine.onDisconnected();
    t.sent.length = 0;
    t.engine.onConnected();
    t.engine.handle(FrameType.InboxResult, { items: [{ conv_id: 1, last_seq: 3, read_seq: 3, unread: 0 }] });
    expect(t.types()).not.toContain(FrameType.Read);
  });
});

describe('chat engine: event amplification (P3)', () => {
  it('a reconnect announces only conversations that are new or whose INBOX row moved something', () => {
    const t = setup();
    t.engine.onConnected();
    const items = Array.from({ length: 200 }, (_, i) => ({ conv_id: i + 1, last_seq: 0, read_seq: 0, unread: 0 }));
    t.engine.handle(FrameType.InboxResult, { items });
    expect(t.changed).toHaveLength(200);
    t.engine.onDisconnected();
    t.changed.length = 0;
    t.engine.onConnected();
    items[4] = { conv_id: 5, last_seq: 3, read_seq: 0, unread: 3 };
    t.engine.handle(FrameType.InboxResult, { items: [...items, { conv_id: 201, last_seq: 0, read_seq: 0, unread: 0 }] });
    expect(t.changed).toEqual([5, 201]);
  });
});

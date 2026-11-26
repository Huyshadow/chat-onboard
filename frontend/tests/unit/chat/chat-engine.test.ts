import { describe, expect, it } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import type { SendStageFields } from '../../../src/chat/application/chat-engine';
import type { StoredMessage } from '../../../src/shared/ipc/dal';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { IDLE_DIFFERENCE_MS } from '../../../src/chat/application/engine';
import { fakeDifference, pushOf } from '../../helpers/memory-sync';

const msg = (conv_id: number, seq: number, sender = 'alice') => ({
  conv_id,
  server_id: seq,
  server_msg_id: `s-${conv_id}-${seq}`,
  sender,
  body: `m${seq}`,
  ts: 1_700_000_000_000 + seq,
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function setup() {
  const sent: { type: number; payload: Record<string, unknown> }[] = [];
  const persisted: StoredMessage[] = [];
  const phases: string[] = [];
  const changed: number[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const stages: [string, string, SendStageFields][] = [];
  const difference = fakeDifference();
  const engine = createEngine({
    stage: (entry, stage, fields) => stages.push([entry.clientMsgId, stage, fields]),
    user: 'bob',
    schedule: (fn, ms) => {
      // The idle getDifference timer belongs to the receive side (engine.test.ts); these tests watch the send timers.
      if (ms === IDLE_DIFFERENCE_MS) return () => undefined;
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
    send: (type, payload) => sent.push({ type, payload: payload as Record<string, unknown> }),
    persistState: () => undefined,
    changed: (c) => changed.push(c),
    phase: (p) => phases.push(p),
    applyUpdates: async (page) => { persisted.push(...page.messages); },
    difference: () => difference,
  });
  const types = () => sent.map((s) => s.type);
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
  };
  return { engine, sent, persisted, phases, changed, types, timers, fire, stages };
}

/** Connected: new messages go at once (D3); catch-up runs beside them. */
function online(t: ReturnType<typeof setup>) {
  t.engine.onConnected();
  t.sent.length = 0;
}

describe('chat engine: reaction baseline', () => {
  it('a pushed message carries its reaction_revision as reactionRev; one without it has none', async () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.MsgBatch, pushOf({ ...msg(1, 1), reaction_revision: '4' }));
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 2)));
    await flush();
    expect(t.persisted.map((m) => [m.serverId, m.reactionRev])).toEqual([[1, 4], [2, undefined]]);
  });

  it('my own sent message, stored at its ACK, has no reactionRev (its played revision starts at 0)', async () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 });
    t.engine.handle(FrameType.Ack, { client_msg_id: 'c-1', server_msg_id: 's', conv_id: 1, server_id: 1, ts: 5, pts: 1, pts_count: 1 });
    await flush();
    expect(t.persisted).toHaveLength(1);
    expect(t.persisted[0]).not.toHaveProperty('reactionRev');
  });
});

describe('chat engine: sending', () => {
  const entry = { clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 };

  it('sends at once when online and stores its own message at the ACKed seq', async () => {
    const t = setup();
    online(t);
    void t.engine.queueSend(entry);
    expect(t.sent).toEqual([{ type: FrameType.Send, payload: { conv_id: 1, client_msg_id: 'c-1', body: 'hi', dev_seq: 1, inc: expect.any(String) } }]);
    t.engine.handle(FrameType.Ack, { client_msg_id: 'c-1', server_msg_id: 's', conv_id: 1, server_id: 1, ts: 5, pts: 1, pts_count: 1 });
    await flush();
    expect(t.engine.outbox.size).toBe(0);
    expect(t.persisted).toMatchObject([{ serverId: 1, sender: 'bob', body: 'hi', clientMsgId: 'c-1' }]);
  });

  it('holds a message queued offline and sends it on connect, beside catch-up (D3)', () => {
    const t = setup();
    void t.engine.queueSend(entry);
    expect(t.sent).toEqual([]);
    t.engine.onConnected();
    expect(t.types()).toEqual([FrameType.Send]);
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
    expect(t.sent.filter((s) => s.type === FrameType.Send).map((s) => s.payload.client_msg_id)).toEqual(['c-1']);
  });
});

describe('chat engine: read', () => {
  it('moves the read seq up to the committed synced_id, sends READ once, never moves it down', async () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 1)));
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 2)));
    await flush();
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
  // pts = seq: one conversation, so my log and its server_ids count together here.
  const ack = (t: ReturnType<typeof setup>, id: string, conv: number, seq: number) =>
    t.engine.handle(FrameType.Ack, { client_msg_id: id, server_msg_id: `s${seq}`, conv_id: conv, server_id: seq, ts: seq, pts: seq, pts_count: 1 });

  it('sends every queued message of a conversation at once, numbered 1, 2, 3 within one incarnation', async () => {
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
    await flush();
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

  it('on ERROR retry resends the whole window in order after one jittered delay, same ids and numbers (go-back-N)', async () => {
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
    // Each row leaves the outbox once its own update (the ACK's pts) is saved.
    await flush();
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
      phase: () => undefined,
      changed: (c) => log.push(`draw ${c}`),
      persistState: () => { log.push('save'); return new Promise<boolean>((resolve) => saves.push(resolve)); },
      applyUpdates: async () => undefined,
      difference: () => null,
    });
    const sendIds = () => sent.filter((f) => f.type === FrameType.Send).map((f) => f.payload.client_msg_id);
    // Going online saves too; those saves are not the ones a test finishes.
    const goOnline = () => {
      engine.onConnected();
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
    t.engine.handle(FrameType.Ack, { client_msg_id: 'a', server_msg_id: 's1', conv_id: 1, server_id: 1, ts: 1, pts: 1, pts_count: 1 });
    await flush();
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

  it('a ref-less ERROR while online (a failed READ) does not disturb anything', async () => {
    const t = setup();
    online(t);
    await flush();
    t.engine.handle(FrameType.Error, { code: 'retry' });
    expect(t.timers).toEqual([]);
    expect(t.phases.at(-1)).toBe('online');
  });

  it('a send retry timer that fires while a pushed gap waits does not wedge the conversation', async () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.engine.handle(FrameType.Error, { code: 'retry', ref: 'a' });
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 3)));
    await flush();
    t.fire();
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

  it('its own messages are read: an ACK and a push from its other device move readSeq up', async () => {
    const t = setup();
    online(t);
    void t.engine.queueSend({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.engine.handle(FrameType.Ack, { client_msg_id: 'a', server_msg_id: 's1', conv_id: 1, server_id: 1, ts: 1, pts: 1, pts_count: 1 });
    await flush();
    expect(t.engine.convs.get(1)!.readSeq).toBe(1);
    t.engine.handle(FrameType.MsgBatch, pushOf({ ...msg(1, 2), sender: 'bob' }));
    await flush();
    expect(t.engine.convs.get(1)!.readSeq).toBe(2);
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 3)));
    await flush();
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

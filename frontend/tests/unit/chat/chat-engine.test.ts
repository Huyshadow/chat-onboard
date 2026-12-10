import { describe, expect, it } from 'vitest';
import { createEngine } from '../../../src/chat/adapters/server/engine';
import type { SendStageFields } from '../../../src/chat/application/engine/chat-engine';
import type { StoredMessage } from '../../../src/shared/ipc/dal';
import { FrameType } from '../../../src/chat/adapters/server/frame';
import { IDLE_DIFFERENCE_MS } from '../../../src/chat/application/engine/engine-helpers';
import { fakeDifference, pushOf } from '../../helpers/memory-sync';

const msg = (conv_id: number, seq: number, sender = 'alice') => ({
  conv_id,
  server_id: seq,
  server_msg_id: `s-${conv_id}-${seq}`,
  sender,
  body: `m${seq}`,
  ts: 1_700_000_000_000 + seq,
});

const itemIds = (payload: Record<string, unknown>) =>
  (payload.items as { client_msg_id: string }[]).map((item) => item.client_msg_id);

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function setup(persistState: () => unknown = () => undefined, applyGate: Promise<void> = Promise.resolve()) {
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
    persistState,
    changed: (c) => changed.push(c),
    phase: (p) => phases.push(p),
    applyUpdates: async (page) => { await applyGate; persisted.push(...page.messages); },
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

describe('chat engine: reactions are not on a message', () => {
  it('a pushed message is stored without reaction fields, even when an older server still sends them (the react log brings the counts)', async () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.MsgBatch, pushOf({ ...msg(1, 1), reaction_revision: '4', reactions: [{ user_id: 'alice', react_key: 'heart', count: '2' }] }));
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 2)));
    await flush();
    expect(t.persisted.map((m) => [m.serverId, Object.keys(m).filter((k) => k.startsWith('reaction'))])).toEqual([[1, []], [2, []]]);
  });

  it('my own sent message, stored at its ACK, has no reactionRev (its played revision starts at 0)', async () => {
    const t = setup();
    online(t);
    void t.engine.submit({ clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 });
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'c-1', server_msg_id: 's', server_id: 1, ts: 5, pts: 1, pts_count: 1 }] });
    await flush();
    expect(t.persisted).toHaveLength(1);
    expect(t.persisted[0]).not.toHaveProperty('reactionRev');
    expect(t.persisted[0]).not.toHaveProperty('reactions');
  });
});

describe('chat engine: sending', () => {
  const entry = { clientMsgId: 'c-1', convId: 1, body: 'hi', ts: 1 };

  it('sends at once when online and stores its own message at the ACKed seq', async () => {
    const t = setup();
    online(t);
    void t.engine.submit(entry);
    t.fire();
    expect(t.sent).toEqual([{ type: FrameType.SendBatch, payload: { conv_id: 1, items: [{ client_msg_id: 'c-1', body: 'hi' }] } }]);
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'c-1', server_msg_id: 's', server_id: 1, ts: 5, pts: 1, pts_count: 1 }] });
    await flush();
    expect(t.engine.outbox.size).toBe(0);
    expect(t.persisted).toMatchObject([{ serverId: 1, sender: 'bob', body: 'hi', clientMsgId: 'c-1' }]);
  });

  it('a save that ends after the ACK does not send the acked row again', async () => {
    let endSave = () => {};
    let endApply = () => {};
    const t = setup(() => new Promise<void>((resolve) => { endSave = resolve; }), new Promise<void>((resolve) => { endApply = resolve; }));
    online(t);
    void t.engine.submit(entry);
    t.fire();
    expect(t.types()).toEqual([FrameType.SendBatch]);
    // The ACK comes, and the outbox save ends before the acked message is saved: the row is still in the outbox.
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'c-1', server_msg_id: 's', server_id: 1, ts: 5, pts: 1, pts_count: 1 }] });
    endSave();
    await flush();
    t.fire();
    expect(t.types()).toEqual([FrameType.SendBatch]);
    endApply();
    await flush();
    expect(t.engine.outbox.size).toBe(0);
  });

  it('holds a message queued offline and sends it on connect, beside catch-up (D3)', () => {
    const t = setup();
    void t.engine.submit(entry);
    expect(t.sent).toEqual([]);
    t.engine.onConnected();
    expect(t.types()).toEqual([FrameType.SendBatch]);
  });

  it('marks an entry failed on forbidden', () => {
    const t = setup();
    online(t);
    void t.engine.submit(entry);
    t.fire();
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'rejected', client_msg_id: 'c-1', code: 'forbidden' }] });
    expect(t.engine.outbox.get('c-1')!.state).toBe('failed');
  });

  it('resends every pending entry after a reconnect, with the same client_msg_id', () => {
    const t = setup();
    online(t);
    void t.engine.submit(entry);
    t.engine.onDisconnected();
    t.sent.length = 0;
    t.engine.onConnected();
    expect(t.sent.filter((s) => s.type === FrameType.SendBatch).flatMap((s) => itemIds(s.payload))).toEqual(['c-1']);
  });
});

describe('chat engine: read', () => {
  it('moves the read seq up to the committed last_msg_id, sends READ once, never moves it down', async () => {
    const t = setup();
    online(t);
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 1)));
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 2)));
    await flush();
    t.sent.length = 0;
    expect(t.engine.markRead(1)).toBe(2);
    expect(t.engine.markRead(1)).toBe(2);
    expect(t.sent).toEqual([]); // debounced (READ_DEBOUNCE_MS)
    t.fire();
    expect(t.sent).toEqual([{ type: FrameType.Read, payload: { conv_id: 1, up_to: 2 } }]);
  });
});

describe('chat engine: wire batching', () => {
  const a = { clientMsgId: 'a', convId: 1, body: 'A', ts: 1 };
  const b = { clientMsgId: 'b', convId: 1, body: 'B', ts: 2 };

  it('encodes ordered items in one SEND_BATCH and stores both accepted rows', async () => {
    const t = setup();
    online(t);
    void t.engine.submit(a);
    void t.engine.submit(b);
    t.fire();
    expect(t.sent).toEqual([{ type: FrameType.SendBatch, payload: { conv_id: 1, items: [
      { client_msg_id: 'a', body: 'A' }, { client_msg_id: 'b', body: 'B' },
    ] } }]);
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [
      { status: 'ok', client_msg_id: 'a', server_msg_id: 's1', server_id: 1, ts: 10, pts: 1, pts_count: 1 },
      { status: 'dup', client_msg_id: 'b', server_msg_id: 's2', server_id: 2, ts: 11, pts: 2, pts_count: 1 },
    ] });
    await flush();
    expect(t.persisted.map((m) => m.body)).toEqual(['A', 'B']);
    expect(t.engine.outbox.size).toBe(0);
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
    const kicks: (() => void)[] = [];
    const engine = createEngine({
      user: 'bob', random: () => 0.5,
      schedule(fn, ms) { if (ms === 0) kicks.push(fn); return () => undefined; },
      send: (type, payload) => {
        sent.push({ type, payload: payload as Record<string, unknown> });
        if (type === FrameType.SendBatch) log.push(`send ${itemIds(payload as Record<string, unknown>).join(',')}`);
      },
      phase: () => undefined,
      changed: (c) => log.push(`draw ${c}`),
      persistState: () => { log.push('save'); return new Promise<boolean>((resolve) => saves.push(resolve)); },
      applyUpdates: async () => undefined,
      difference: () => null,
    });
    const sendIds = () => sent.filter((f) => f.type === FrameType.SendBatch).flatMap((f) => itemIds(f.payload));
    // Going online saves too; those saves are not the ones a test finishes.
    const goOnline = () => {
      engine.onConnected();
      for (const save of saves.splice(0)) save(true);
      log.length = 0;
    };
    return { engine, saves, sent, log, sendIds, goOnline, pump: () => { for (const kick of kicks.splice(0)) kick(); } };
  }

  it('normal send: the bubble is drawn, the save starts and SEND goes out, without waiting for the disk or earlier ACKs', async () => {
    const t = slowDisk();
    t.goOnline();
    const qa = t.engine.submit(a);
    const qb = t.engine.submit(b);
    t.pump();
    expect(t.sendIds()).toEqual(['a', 'b']);
    expect(t.log).toEqual(['save', 'draw 1', 'save', 'draw 1', 'send a,b']);
    for (const save of t.saves) save(true);
    expect(await Promise.all([qa, qb])).toEqual([true, true]);
    expect(t.engine.notSaved('a')).toBe(false);
  });

  it('case 1, local database dies: the send is already out, the row stays in memory as sending and is stored on ACK', async () => {
    const t = slowDisk();
    t.goOnline();
    const qa = t.engine.submit(a);
    t.saves[0]!(false);
    expect(await qa).toBe(true);
    t.pump();
    expect(t.sendIds()).toEqual(['a']);
    expect(t.engine.outbox.get('a')?.state).toBe('pending');
    expect(t.engine.notSaved('a')).toBe(true);
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'a', server_msg_id: 's1', server_id: 1, ts: 1, pts: 1, pts_count: 1 }] });
    await flush();
    expect(t.engine.outbox.has('a')).toBe(false);
    expect(t.engine.notSaved('a')).toBe(false);
    expect(t.engine.convs.get(1)?.cursor).toBe(1);
  });

  it('case 3, both die: the row is kept in memory, marked not saved, and sent with the same id after reconnect and catch-up', async () => {
    const t = slowDisk();
    const qa = t.engine.submit(a);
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
    const qa = t.engine.submit(a);
    t.saves[0]!(false);
    await qa;
    const qb = t.engine.submit(b);
    t.saves[1]!(true);
    await qb;
    expect(t.engine.notSaved('a')).toBe(false);
  });

  it('a resend of the same id while its save runs sends nothing twice', async () => {
    const t = slowDisk();
    t.goOnline();
    const first = t.engine.submit(a);
    const again = t.engine.submit(a);
    for (const save of t.saves) save(true);
    expect(await Promise.all([first, again])).toEqual([true, true]);
    t.pump();
    expect(t.sendIds()).toEqual(['a']);
  });

  it('an attachment still waits for its own save: its upload resumes from the saved file path', async () => {
    const t = slowDisk();
    t.goOnline();
    const photo = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: 's1', name: 'p.png', size: 3, mime: 'image/png', mediaId: '00000000-0000-4000-8000-000000000001' } };
    const qp = t.engine.submit(photo as never);
    const qb = t.engine.submit(b);
    t.pump();
    expect(t.sendIds()).toEqual(['b']); // The text can go while the photo waits for its save.
    for (const save of t.saves) save(true);
    await Promise.all([qp, qb]);
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'b', server_msg_id: 's1', server_id: 1, ts: 1, pts: 1, pts_count: 1 }] });
    expect(t.sendIds()).toEqual(['b', 'p']);
  });

  it('an attachment whose save fails is not admitted, as before', async () => {
    const t = slowDisk();
    t.goOnline();
    const photo = { clientMsgId: 'p', convId: 1, body: '', ts: 1, attachment: { source: 's1', name: 'p.png', size: 3, mime: 'image/png', mediaId: '00000000-0000-4000-8000-000000000001' } };
    const qp = t.engine.submit(photo as never);
    t.saves[0]!(false);
    expect(await qp).toBe(false);
    expect(t.sendIds()).toEqual([]);
  });
});

describe('chat engine: review fixes', () => {
  const sends = (t: ReturnType<typeof setup>) => t.sent.filter((f) => f.type === FrameType.SendBatch).flatMap((f) => itemIds(f.payload));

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
    void t.engine.submit({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.fire();
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, status: 'retry' });
    t.engine.handle(FrameType.MsgBatch, pushOf(msg(1, 3)));
    await flush();
    t.fire();
    expect(sends(t)).toEqual(['a', 'a']);
  });

  it('queuing the same client_msg_id twice sends it once', () => {
    const t = setup();
    online(t);
    const e = { clientMsgId: 'a', convId: 1, body: 'A', ts: 1 };
    void t.engine.submit(e);
    void t.engine.submit(e);
    t.fire();
    expect(sends(t)).toEqual(['a']);
    expect(t.engine.outbox.size).toBe(1);
  });

  it('its own messages are read: an ACK and a push from its other device move readSeq up', async () => {
    const t = setup();
    online(t);
    void t.engine.submit({ clientMsgId: 'a', convId: 1, body: 'A', ts: 1 });
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'a', server_msg_id: 's1', server_id: 1, ts: 1, pts: 1, pts_count: 1 }] });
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
    await t.engine.submit({ clientMsgId: 'a', convId: 1, body: 'hi', ts: 1 });
    t.fire();
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'ok', client_msg_id: 'a', server_msg_id: 's', server_id: 7, ts: 2 }] });
    expect(t.stages).toEqual([
      ['a', 'saved', { convId: 1 }],
      ['a', 'transmit', { convId: 1, attempt: 0 }],
      ['a', 'acked', { convId: 1, seq: 7 }],
    ]);
  });

  it('numbers each resend after a retry answer, and reports a refusal as failed', async () => {
    const t = setup();
    online(t);
    await t.engine.submit({ clientMsgId: 'a', convId: 1, body: 'hi', ts: 1 });
    t.fire();
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, status: 'retry' });
    t.fire();
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'rejected', client_msg_id: 'a', code: 'forbidden' }] });
    expect(t.stages.filter(([, stage]) => stage !== 'saved')).toEqual([
      ['a', 'transmit', { convId: 1, attempt: 0 }],
      ['a', 'retry', { convId: 1, attempt: 1 }],
      ['a', 'transmit', { convId: 1, attempt: 1 }],
      ['a', 'failed', { convId: 1, code: 'forbidden' }],
    ]);
  });

  it('keeps raw rejection codes off the next message transmit stage', async () => {
    const t = setup();
    online(t);
    await t.engine.submit({ clientMsgId: 'a', convId: 1, body: 'first', ts: 1 });
    t.fire();
    await t.engine.submit({ clientMsgId: 'b', convId: 1, body: 'second', ts: 2 });
    t.engine.handle(FrameType.AckBatch, { conv_id: 1, items: [{ status: 'rejected', client_msg_id: 'a', code: 'forbidden' }] });
    expect(t.stages.slice(-2)).toEqual([
      ['a', 'failed', { convId: 1, code: 'forbidden' }],
      ['b', 'transmit', { convId: 1, attempt: 0 }],
    ]);
  });
});

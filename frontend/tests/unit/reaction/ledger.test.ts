import { describe, expect, it } from 'vitest';
import { CONVERGE_WINDOW_MS, ledgerLine, parseSlogLine, reconcile } from '../../../scripts/okr/ledger.mjs';

// Client events as the collector writes them (the envelope's op_id is the client_react_id), and the backend's react.batch / react.applied
// lines as the text logger writes them (parseSlogLine turns each into one of these objects).
type Ev = Record<string, unknown>;
const dev = (device: string): Ev => ({ device_id: device, ts_client: { wall: 1_000, mono: 1 } });
const tap = (op: string, msg: number, device = 'A'): Ev => ({ ...dev(device), event: 'react.tap', op_id: op, msg_id: msg, action: 'add' });
const acked = (ops: string[], revs: Array<[number, number]>, device = 'A', status = 'OK'): Ev => ({ ...dev(device), event: 'react.acked', op_ids: ops, status, revs });
const batch = (trace: string, ops: string[]): Ev => ({ event: 'react.batch', trace_id: trace, ops: ops.join(','), status: 'OK' });
const applied = (trace: string, msgs: string, replayed = ''): Ev => ({ event: 'react.applied', trace_id: trace, msgs, status: 'OK', replayed });
// A SIGNAL and its paint are per chat: {conv, seq}.
const signal = (conv: number, rev: number, device: string): Ev => ({ ...dev(device), event: 'react.signal_recv', conv_id: conv, rev, commit_ms: 5_000 });
const converged = (conv: number, rev: number, ms: number, device: string): Ev => ({ ...dev(device), event: 'react.converged', conv_id: conv, rev, converge_ms: ms });

describe('reconcile', () => {
  it('lists a tap that never got an ACK as lost', () => {
    const l = reconcile([
      tap('op1', 7), tap('op2', 7), tap('op3', 8),
      acked(['op1', 'op2'], [[7, 4]]),
      batch('t1', ['op1', 'op2']), applied('t1', '7:4'),
    ]);
    expect(l.taps).toBe(3);
    expect(l.applied).toBe(2);
    expect(l.lost).toEqual(['op3']);
    expect(l.doubled).toEqual([]);
  });

  it('does not call an op lost when the lane merged it away before sending', () => {
    const l = reconcile([tap('op1', 7), tap('op2', 7), { ...dev('A'), event: 'react.merged_away', op_id: 'op1' }, acked(['op2'], [[7, 4]]), batch('t1', ['op2']), applied('t1', '7:4')]);
    expect(l.lost).toEqual([]);
    expect(l.taps).toBe(2);
    expect(l.applied).toBe(1);
  });

  it('lists an ACKed op whose commit no core line carries as lost', () => {
    const l = reconcile([tap('op1', 7), acked(['op1'], [[7, 4]]), batch('t9', ['x']), applied('t9', '9:1')]);
    expect(l.lost).toEqual(['op1']);
    expect(l.applied).toBe(0);
  });

  it('counts a committed no-op clear and requires a commit for the exact v11 op sequence', () => {
    const l = reconcile([
      tap('clear', 7), tap('missing', 7),
      { ...acked(['clear', 'missing'], [[7, 4], [7, 5]]), seqs: [['clear', 4], ['missing', 5]] },
      batch('t1', ['clear', 'missing']), applied('t1', ''),
      parseSlogLine('time=t level=DEBUG msg=react.logged conv=1 msg=7 seq=4 op=clear amount=0')!,
    ]);
    expect(l.applied).toBe(1);
    expect(l.lost).toEqual(['missing']);
  });

  it('does not call an op lost for a rejected op the ACK left out of its revs', () => {
    const l = reconcile([tap('op1', 7), tap('op2', 8), acked(['op1', 'op2'], [[7, 4]]), batch('t1', ['op1', 'op2']), applied('t1', '7:4')]);
    expect(l.lost).toEqual([]);
    expect(l.applied).toBe(1);
  });

  it('lists an op that two core react.applied lines committed at different revs as doubled', () => {
    const l = reconcile([
      tap('op1', 7), acked(['op1'], [[7, 5]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1']), applied('t2', '7:5'),
    ]);
    expect(l.doubled).toEqual(['op1']);
  });

  it('does not call a deduped resend doubled, also when another device moved the message on: the resend is answered with the CURRENT rev', () => {
    // op1 committed at rev 4; another device changed the message to rev 5; the resend of op1 (its ACK was lost) is answered from the
    // message's current state, so the second react.applied line says 7:5, and names op1 as replayed.
    const l = reconcile([
      tap('op1', 7), acked(['op1'], [[7, 5]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1']), applied('t2', '7:5', 'op1'),
    ]);
    expect(l.doubled).toEqual([]);
    expect(l.lost).toEqual([]);
  });

  it('a resend that replays and carries new ops: only the replayed op is exempt', () => {
    const l = reconcile([
      tap('op1', 7), tap('op2', 7), acked(['op1'], [[7, 5]]), acked(['op2'], [[7, 6]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1', 'op2']), applied('t2', '7:6', 'op1'),
    ]);
    expect(l.doubled).toEqual([]);
  });

  it('still lists an op committed twice when no line says it replayed (a real double apply)', () => {
    const l = reconcile([
      tap('op1', 7), acked(['op1'], [[7, 5]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1']), applied('t2', '7:5', 'op9'),
    ]);
    expect(l.doubled).toEqual(['op1']);
  });

  it('a deduped resend whose rev did not move is not doubled either', () => {
    const l = reconcile([
      tap('op1', 7), acked(['op1'], [[7, 4]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1']), applied('t2', '7:4', 'op1'),
    ]);
    expect(l.doubled).toEqual([]);
    expect(l.lost).toEqual([]);
  });

  it('lists a signal with no converged within 6,000 ms as never converged and keeps it in the percentile denominator', () => {
    const l = reconcile([
      signal(7, 4, 'B'), signal(7, 4, 'C'), signal(7, 4, 'D'),
      converged(7, 4, 100, 'B'), converged(7, 4, 200, 'C'),
    ]);
    expect(l.neverConverged).toEqual([[7, 4]]);
    // 3 samples: 100, 200 and the one that never came. Dropping it would make p95 200.
    expect(l.convergeP).toEqual({ p50: 200, p95: Infinity, p99: Infinity });
  });

  it('counts a converged that took longer than the window as never converged', () => {
    const l = reconcile([signal(7, 4, 'B'), converged(7, 4, CONVERGE_WINDOW_MS + 1, 'B')]);
    expect(l.neverConverged).toEqual([[7, 4]]);
  });

  it('takes a newer rev painted by the device as converging an older signal, and a held rev as not owed', () => {
    const l = reconcile([
      signal(7, 4, 'B'), signal(7, 5, 'B'), converged(7, 5, 300, 'B'),
      signal(8, 2, 'C'), { ...dev('C'), event: 'react.signal_skipped', conv_id: 8, rev: 2, reason: 'rev_held' },
    ]);
    expect(l.neverConverged).toEqual([]);
    expect(l.convergeP.p95).toBe(300);
  });

  it('matches converged to the device that received the signal', () => {
    const l = reconcile([signal(7, 4, 'B'), converged(7, 4, 100, 'C')]);
    expect(l.neverConverged).toEqual([[7, 4]]);
  });

  it('computes p50 / p95 / p99 by nearest rank over every converged device', () => {
    const evs: Ev[] = [];
    for (let i = 1; i <= 100; i += 1) evs.push(signal(i, 1, 'B'), converged(i, 1, i * 10, 'B'));
    expect(reconcile(evs).convergeP).toEqual({ p50: 500, p95: 950, p99: 990 });
  });

  it('is empty and null for no events', () => {
    expect(reconcile([])).toEqual({ taps: 0, applied: 0, lost: [], doubled: [], neverConverged: [], diverged: [], convergeP: { p50: null, p95: null, p99: null }, backendLines: 0 });
  });
});

describe('parseSlogLine', () => {
  it('keeps the event name and the message id from a react.logged line', () => {
    expect(parseSlogLine('time=t level=DEBUG msg=react.logged conv=1 msg=7 seq=1234567890123456 op=clear amount=0'))
      .toMatchObject({ event: 'react.logged', msg_id: 7, seq: 1234567890123456 });
  });
  it('keeps the replayed op ids as text, +N included', () => {
    expect(parseSlogLine('time=t level=DEBUG msg=react.applied trace_id=ab12 conv=1 batch_n=2 status=OK msgs=7:5 replayed=1234,+3 db_ms=2'))
      .toMatchObject({ event: 'react.applied', replayed: '1234,+3' });
  });

  it('reads a text-logger line, quoted values included', () => {
    expect(parseSlogLine('time=2026-12-02T22:55:54.556+07:00 level=DEBUG msg=react.batch node=ui-cs role=cs trace_id=c7f4 conv=73 ops=a,b batch_n=2 status=OK bucket="" core_ms=31'))
      .toMatchObject({ event: 'react.batch', trace_id: 'c7f4', ops: 'a,b', status: 'OK', bucket: '', core_ms: 31 });
  });
  it('leaves other lines out', () => {
    expect(parseSlogLine('time=2026-12-02T22:55:54.556+07:00 level=INFO msg="core ready"')).toBeUndefined();
    expect(parseSlogLine('garbage')).toBeUndefined();
  });
});

describe('diverged', () => {
  const diverged = (device: string, msg: number, local: number, server: number): Ev => ({ ...dev(device), event: 'react.diverged', conv_id: 1, msg_id: msg, local_rev: local, server_rev: server });

  it('counts each react.diverged: which device, which message, at which revs', () => {
    const l = reconcile([diverged('A', 7, 2, 7), diverged('B', 9, 4, 4)]);
    expect(l.diverged).toEqual([
      { device: 'A', msg: 7, local_rev: 2, server_rev: 7 },
      { device: 'B', msg: 9, local_rev: 4, server_rev: 4 },
    ]);
  });

  it('the same device, message and server rev reported twice is one', () => {
    expect(reconcile([diverged('A', 7, 2, 7), diverged('A', 7, 3, 7)]).diverged).toHaveLength(1);
    expect(reconcile([diverged('A', 7, 2, 7), diverged('A', 7, 2, 8)]).diverged).toHaveLength(2);
  });

  it('is empty for a run with none, and does not disturb the other counts', () => {
    const l = reconcile([tap('op1', 7), acked(['op1'], [[7, 4]]), batch('t1', ['op1']), applied('t1', '7:4')]);
    expect(l.diverged).toEqual([]);
    expect(l.lost).toEqual([]);
  });
});

describe('ledgerLine', () => {
  it('prints the four counts', () => {
    expect(ledgerLine(reconcile([]))).toBe('lost 0 · doubled 0 · never converged 0 · diverged 0');
  });

  it('says how many diverged', () => {
    expect(ledgerLine(reconcile([{ ...dev('A'), event: 'react.diverged', msg_id: 7, local_rev: 2, server_rev: 7 }]))).toBe('lost 0 · doubled 0 · never converged 0 · diverged 1');
  });
});

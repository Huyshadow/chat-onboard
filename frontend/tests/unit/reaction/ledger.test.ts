import { describe, expect, it } from 'vitest';
import { CONVERGE_WINDOW_MS, ledgerLine, parseSlogLine, reconcile } from '../../../scripts/okr/ledger.mjs';

// Client events as the collector writes them (the envelope's op_id is the client_react_id), and the backend's react.batch / react.applied
// lines as the text logger writes them (parseSlogLine turns each into one of these objects).
type Ev = Record<string, unknown>;
const dev = (device: string): Ev => ({ device_id: device, ts_client: { wall: 1_000, mono: 1 } });
const tap = (op: string, msg: number, device = 'A'): Ev => ({ ...dev(device), event: 'react.tap', op_id: op, msg_id: msg, action: 'add' });
const acked = (ops: string[], revs: Array<[number, number]>, device = 'A', status = 'OK'): Ev => ({ ...dev(device), event: 'react.acked', op_ids: ops, status, revs });
const batch = (trace: string, ops: string[]): Ev => ({ event: 'react.batch', trace_id: trace, ops: ops.join(','), status: 'OK' });
const applied = (trace: string, msgs: string): Ev => ({ event: 'react.applied', trace_id: trace, msgs, status: 'OK' });
const signal = (msg: number, rev: number, device: string): Ev => ({ ...dev(device), event: 'react.signal_recv', msg_id: msg, rev, commit_ms: 5_000 });
const converged = (msg: number, rev: number, ms: number, device: string): Ev => ({ ...dev(device), event: 'react.converged', msg_id: msg, rev, converge_ms: ms });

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

  it('does not call a deduped resend doubled: the same rev comes back', () => {
    const l = reconcile([
      tap('op1', 7), acked(['op1'], [[7, 4]]),
      batch('t1', ['op1']), applied('t1', '7:4'),
      batch('t2', ['op1']), applied('t2', '7:4'),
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
      signal(8, 2, 'C'), { ...dev('C'), event: 'react.signal_skipped', msg_id: 8, rev: 2, reason: 'rev_held' },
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
    expect(reconcile([])).toEqual({ taps: 0, applied: 0, lost: [], doubled: [], neverConverged: [], convergeP: { p50: null, p95: null, p99: null }, backendLines: 0 });
  });
});

describe('parseSlogLine', () => {
  it('reads a text-logger line, quoted values included', () => {
    expect(parseSlogLine('time=2026-12-02T22:55:54.556+07:00 level=DEBUG msg=react.batch node=ui-cs role=cs trace_id=c7f4 conv=73 ops=a,b batch_n=2 status=OK bucket="" core_ms=31'))
      .toMatchObject({ event: 'react.batch', trace_id: 'c7f4', ops: 'a,b', status: 'OK', bucket: '', core_ms: 31 });
  });
  it('leaves other lines out', () => {
    expect(parseSlogLine('time=2026-12-02T22:55:54.556+07:00 level=INFO msg="core ready"')).toBeUndefined();
    expect(parseSlogLine('garbage')).toBeUndefined();
  });
});

describe('ledgerLine', () => {
  it('prints the three counts', () => {
    expect(ledgerLine(reconcile([]))).toBe('lost 0 · doubled 0 · never converged 0');
  });
});

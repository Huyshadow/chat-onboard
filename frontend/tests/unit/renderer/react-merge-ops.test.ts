import { describe, expect, it } from 'vitest';
import type { PendingOp } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import { mergePending } from '../../../src/renderer/features/chat/application/reactions/react-merge-ops';

// The merge note of the sender lane (A3): what is sent is the shortest list that ends in the same state. `mine` is what
// I already have on the message: the local DB, the ACKed ops and the ops in flight.

let seq = 0;
const op = (id: string, over: Partial<PendingOp> = {}): PendingOp => ({
  clientReactId: id, conv: 1, serverId: 100, op: 'add', emoji: '❤️', at: 0, seq: ++seq, ...over,
});
const add = (id: string, emoji: string, over: Partial<PendingOp> = {}) => op(id, { op: 'add', emoji, ...over });
const clr = (id: string, emoji?: string, over: Partial<PendingOp> = {}) => {
  const o = op(id, { op: 'clear', ...over });
  if (emoji === undefined) delete o.emoji;
  else o.emoji = emoji;
  return o;
};
const none = () => new Set<string>();
const has = (...emojis: string[]) => () => new Set(emojis);
const ids = (ops: readonly PendingOp[]) => ops.map((o) => o.clientReactId);

describe('mergePending (A3)', () => {
  it('+❤️ then clear ❤️ drops the add', () => {
    const r = mergePending([add('a', '❤️'), clr('b', '❤️')], none);
    expect(ids(r.kept)).toEqual(['b']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('clear all drops all earlier unsent ops of that msg', () => {
    const r = mergePending([add('a', '👍'), add('b', '❤️'), clr('c')], none);
    expect(ids(r.kept)).toEqual(['c']);
    expect(ids(r.dropped)).toEqual(['a', 'b']);
  });

  it('clear all also drops an earlier unsent clear of one emoji', () => {
    expect(ids(mergePending([clr('a', '👍'), clr('b')], has('👍', '❤️')).kept)).toEqual(['b']);
  });

  it('clear with nothing to remove is dropped', () => {
    const r = mergePending([clr('a', '❤️')], none);
    expect(r.kept).toEqual([]);
    expect(ids(r.dropped)).toEqual(['a']);
    expect(mergePending([clr('b')], none).kept).toEqual([]);
  });

  it('clear of an emoji I do not have is dropped even when I have another', () => {
    expect(mergePending([clr('a', '👍')], has('❤️')).kept).toEqual([]);
  });

  it('clear of an emoji I have is sent', () => {
    expect(ids(mergePending([clr('a', '❤️')], has('❤️')).kept)).toEqual(['a']);
    expect(ids(mergePending([clr('b')], has('❤️')).kept)).toEqual(['b']);
  });

  it('clear then + sends both in order', () => {
    const r = mergePending([clr('a', '❤️'), add('b', '❤️')], has('❤️'));
    expect(ids(r.kept)).toEqual(['a', 'b']);
    expect(r.dropped).toEqual([]);
  });

  it('a second clear of the same emoji has nothing left to remove', () => {
    const r = mergePending([clr('a', '❤️'), clr('b', '❤️')], has('❤️'));
    expect(ids(r.kept)).toEqual(['a']);
    expect(ids(r.dropped)).toEqual(['b']);
  });

  it('adds of other emojis survive a clear of one emoji', () => {
    const r = mergePending([add('a', '❤️'), add('b', '👍'), clr('c', '❤️')], none);
    expect(ids(r.kept)).toEqual(['b', 'c']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('plain adds are all kept: every tap counts', () => {
    expect(ids(mergePending([add('a', '❤️'), add('b', '❤️'), add('c', '👍')], none).kept)).toEqual(['a', 'b', 'c']);
  });

  it('ops on a msg with no server_id wait', () => {
    const r = mergePending([add('a', '❤️', { serverId: null, clientMsgId: 'c-1' }), clr('b', '❤️', { serverId: null, clientMsgId: 'c-1' })], none);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toEqual([]);
  });

  it('other msgs are untouched', () => {
    const r = mergePending(
      [add('a', '❤️'), add('x', '❤️', { serverId: 200 }), clr('b', '❤️'), add('y', '👍', { conv: 2 })],
      none,
    );
    expect(ids(r.kept)).toEqual(['x', 'b', 'y']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('reads mine per message', () => {
    const asked: [number, number][] = [];
    mergePending([clr('a', '❤️', { serverId: 7, conv: 3 })], (conv, serverId) => {
      asked.push([conv, serverId]);
      return new Set();
    });
    expect(asked).toEqual([[3, 7]]);
  });

  it('kept comes back in tap order across messages', () => {
    const a = add('a', '❤️', { serverId: 5 });
    const b = add('b', '👍', { serverId: 6 });
    const c = add('c', '😮', { serverId: 5 });
    expect(ids(mergePending([a, b, c], none).kept)).toEqual(['a', 'b', 'c']);
  });
});

import { describe, expect, it } from 'vitest';
import type { PendingOp } from '../../../src/renderer/features/chat/application/reactions/pending-reacts';
import { mergePending } from '../../../src/renderer/features/chat/application/reactions/react-merge-ops';

// A later clear supersedes earlier operations it covers on the same message.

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
const ids = (ops: readonly PendingOp[]) => ops.map((o) => o.clientReactId);

describe('mergePending (A3)', () => {
  it('+❤️ then clear ❤️ drops the add', () => {
    const r = mergePending([add('a', '❤️'), clr('b', '❤️')]);
    expect(ids(r.kept)).toEqual(['b']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('clear all drops all earlier unsent ops of that msg', () => {
    const r = mergePending([add('a', '👍'), add('b', '❤️'), clr('c')]);
    expect(ids(r.kept)).toEqual(['c']);
    expect(ids(r.dropped)).toEqual(['a', 'b']);
  });

  it('clear all also drops an earlier unsent clear of one emoji', () => {
    expect(ids(mergePending([clr('a', '👍'), clr('b')]).kept)).toEqual(['b']);
  });

  it('keeps an explicit clear for an emoji or the whole message', () => {
    expect(ids(mergePending([clr('a', '❤️')]).kept)).toEqual(['a']);
    expect(ids(mergePending([clr('b')]).kept)).toEqual(['b']);
  });

  it('clear then + sends both in order', () => {
    const r = mergePending([clr('a', '❤️'), add('b', '❤️')]);
    expect(ids(r.kept)).toEqual(['a', 'b']);
    expect(r.dropped).toEqual([]);
  });

  it('the latest clear supersedes an earlier clear of the same emoji', () => {
    const r = mergePending([clr('a', '❤️'), clr('b', '❤️')]);
    expect(ids(r.kept)).toEqual(['b']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('adds of other emojis survive a clear of one emoji', () => {
    const r = mergePending([add('a', '❤️'), add('b', '👍'), clr('c', '❤️')]);
    expect(ids(r.kept)).toEqual(['b', 'c']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('plain adds are all kept: every tap counts', () => {
    expect(ids(mergePending([add('a', '❤️'), add('b', '❤️'), add('c', '👍')]).kept)).toEqual(['a', 'b', 'c']);
  });

  it('ops on a msg with no server_id wait', () => {
    const r = mergePending([add('a', '❤️', { serverId: null, clientMsgId: 'c-1' }), clr('b', '❤️', { serverId: null, clientMsgId: 'c-1' })]);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toEqual([]);
  });

  it('other msgs are untouched', () => {
    const r = mergePending(
      [add('a', '❤️'), add('x', '❤️', { serverId: 200 }), clr('b', '❤️'), add('y', '👍', { conv: 2 })],
    );
    expect(ids(r.kept)).toEqual(['x', 'b', 'y']);
    expect(ids(r.dropped)).toEqual(['a']);
  });

  it('kept comes back in tap order across messages', () => {
    const a = add('a', '❤️', { serverId: 5 });
    const b = add('b', '👍', { serverId: 6 });
    const c = add('c', '😮', { serverId: 5 });
    expect(ids(mergePending([a, b, c]).kept)).toEqual(['a', 'b', 'c']);
  });
});

import { describe, expect, it } from 'vitest';
import { knownFromLoaded, mergeRows, type KnownConversation } from '../../../src/renderer/features/chat/presentation/conversations/rail-rows';
import type { ConversationTitle } from '../../../src/shared/ipc/channels/chat';
import type { ChatViewMessage } from '../../../src/shared/domain/chat-view';

const known = (convId: number, over: Partial<KnownConversation> = {}): KnownConversation => ({ convId, preview: null, lastTs: null, unread: 0, ...over });
const title = (convId: number, over: Partial<ConversationTitle> = {}): ConversationTitle => ({ convId, kind: 'direct', title: `Chat ${convId}`, peer: null, memberCount: 2, members: [], ...over });

describe('mergeRows', () => {
  it('a directory-only conversation comes first', () => {
    const rows = mergeRows([known(1, { preview: 'hi', lastTs: 10 })], [title(1), title(5, { kind: 'group', title: 'Hike' })]);
    expect(rows?.map((r) => r.convId)).toEqual([5, 1]);
    expect(rows?.[0]).toEqual({ convId: 5, title: 'Hike', kind: 'group', peer: null, preview: null, lastTs: null, unread: 0 });
  });

  it('a known conversation takes its title and kind', () => {
    const rows = mergeRows([known(1, { preview: 'hi', lastTs: 10, unread: 3 })], [title(1, { title: 'Bob Tran', kind: 'direct', peer: 'bob' })]);
    expect(rows).toEqual([{ convId: 1, title: 'Bob Tran', kind: 'direct', peer: 'bob', preview: 'hi', lastTs: 10, unread: 3 }]);
  });

  it('a known conversation the directory does not name has no title and counts as a group', () => {
    expect(mergeRows([known(4)], [])).toEqual([{ convId: 4, title: null, kind: 'group', peer: null, preview: null, lastTs: null, unread: 0 }]);
  });

  it('returns null while neither source has loaded', () => {
    expect(mergeRows(null, [])).toBeNull();
  });

  it('lists directory conversations alone while the known list has not loaded, and [] once both are empty', () => {
    expect(mergeRows(null, [title(2)])?.map((r) => r.convId)).toEqual([2]);
    expect(mergeRows([], [])).toEqual([]);
  });

  it('keeps the known order', () => {
    expect(mergeRows([known(3), known(1), known(2)], [title(1), title(2), title(3)])?.map((r) => r.convId)).toEqual([3, 1, 2]);
  });
});

const msg = (convId: number, ts: number, over: Partial<ChatViewMessage> = {}): ChatViewMessage => ({ key: `${convId}:${ts}`, convId, seq: ts, sender: 'bob', body: `body ${convId}/${ts}`, ts, state: 'sent', attachment: null, ...over });

describe('knownFromLoaded', () => {
  it('orders by newest message and puts empty conversations last', () => {
    const rows = knownFromLoaded([1, 2, 3, 4], [msg(1, 10), msg(2, 30), msg(2, 20), msg(3, 20)]);
    expect(rows.map((r) => r.convId)).toEqual([2, 3, 1, 4]);
    expect(rows[0]).toEqual({ convId: 2, preview: 'body 2/30', lastTs: 30, unread: 0 });
    expect(rows[3]).toEqual({ convId: 4, preview: null, lastTs: null, unread: 0 });
  });

  it('previews a pending message but ignores messages of conversations it was not asked about', () => {
    const rows = knownFromLoaded([1], [msg(1, 10), msg(1, 50, { state: 'pending', seq: null, body: 'sending' }), msg(9, 99)]);
    expect(rows).toEqual([{ convId: 1, preview: 'sending', lastTs: 50, unread: 0 }]);
  });

  it('takes unread from the worker counts; a conversation it does not list has none', () => {
    const rows = knownFromLoaded([1, 2], [msg(1, 10), msg(2, 20)], { 1: 4 });
    expect(rows.map((r) => [r.convId, r.unread])).toEqual([[2, 0], [1, 4]]);
  });

  it('keeps the given order for conversations that tie', () => {
    expect(knownFromLoaded([5, 3, 4], []).map((r) => r.convId)).toEqual([5, 3, 4]);
    expect(knownFromLoaded([5, 3], [msg(5, 7), msg(3, 7)]).map((r) => r.convId)).toEqual([5, 3]);
  });

  it('does not preview a failed message', () => {
    expect(knownFromLoaded([1], [msg(1, 10), msg(1, 20, { state: 'failed', seq: null })])).toEqual([{ convId: 1, preview: 'body 1/10', lastTs: 10, unread: 0 }]);
  });
});

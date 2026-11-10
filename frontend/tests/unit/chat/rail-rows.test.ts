import { describe, expect, it } from 'vitest';
import { mergeRows, type KnownConversation } from '../../../src/renderer/features/chat/presentation/utils/rail-rows';
import type { ConversationTitle } from '../../../src/shared/ipc/channels/chat';

const known = (convId: number, over: Partial<KnownConversation> = {}): KnownConversation => ({ convId, preview: null, lastTs: null, unread: 0, ...over });
const title = (convId: number, over: Partial<ConversationTitle> = {}): ConversationTitle => ({ convId, kind: 'direct', title: `Chat ${convId}`, peer: null, memberCount: 2, ...over });

describe('mergeRows', () => {
  it('a directory-only conversation comes first', () => {
    const rows = mergeRows([known(1, { preview: 'hi', lastTs: 10 })], [title(1), title(5, { kind: 'group', title: 'Hike' })]);
    expect(rows?.map((r) => r.convId)).toEqual([5, 1]);
    expect(rows?.[0]).toEqual({ convId: 5, title: 'Hike', kind: 'group', preview: null, lastTs: null, unread: 0 });
  });

  it('a known conversation takes its title and kind', () => {
    const rows = mergeRows([known(1, { preview: 'hi', lastTs: 10, unread: 3 })], [title(1, { title: 'Bob Tran', kind: 'direct' })]);
    expect(rows).toEqual([{ convId: 1, title: 'Bob Tran', kind: 'direct', preview: 'hi', lastTs: 10, unread: 3 }]);
  });

  it('a known conversation the directory does not name has no title and counts as a group', () => {
    expect(mergeRows([known(4)], [])).toEqual([{ convId: 4, title: null, kind: 'group', preview: null, lastTs: null, unread: 0 }]);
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

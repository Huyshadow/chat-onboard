// Zalo PC: only the conversation's last message, when it is mine and sent, says Sent, Delivered or Seen. v1/3 (G12, R6):
// it is read per member: Delivered when at least one member's delivered_id reaches it, Seen when at least one read_id does.
import { describe, expect, it } from 'vitest';
import { receiptLabel } from '../../src/renderer/features/chat/presentation/thread/messages/MessageList';
import type { ThreadMessage } from '../../src/renderer/features/chat/presentation/thread/messages/thread-message';
import { mergeReceipts, type ChatViewMember, type ChatViewReceipts } from '../../src/shared/domain/chat-view';
import { WebReceipts } from '../../src/shared/web-chat';
import { chatReceipts } from '../../src/shared/ipc/channels/chat';

const row = (seq: number | null, over: Partial<ThreadMessage> = {}): ThreadMessage =>
  ({ key: `k${seq}`, clientMsgId: null, mine: true, seq, sender: 'bob', body: 'hi', ts: 0, state: 'sent', attachment: null, ...over });
const member = (userId: string, deliveredId: number, readId: number, readAt: number | null = null): ChatViewMember => ({ userId, deliveredId, readId, readAt });
const rc = (...members: ChatViewMember[]): ChatViewReceipts => ({ members });

describe('receiptLabel', () => {
  it('direct chat: Sent -> Delivered -> Seen as the other person gets further', () => {
    const list = [row(1), row(2)];
    expect(receiptLabel(list, rc(member('alice', 1, 1)))).toEqual({ key: 'k2', label: 'Sent', readers: [] });
    expect(receiptLabel(list, rc(member('alice', 2, 1)))).toEqual({ key: 'k2', label: 'Delivered', readers: [] });
    expect(receiptLabel(list, rc(member('alice', 2, 2)))).toEqual({ key: 'k2', label: 'Seen', readers: ['alice'] });
  });

  it('a chat with no member row yet says Sent', () => {
    expect(receiptLabel([row(1)], rc())).toEqual({ key: 'k1', label: 'Sent', readers: [] });
  });

  it('group: seen by 2 of 4 lists the names, and one delivered-only member is not a reader', () => {
    const list = [row(5), row(60)];
    const group = rc(member('alice', 60, 60), member('carol', 60, 59), member('dave', 60, 60), member('erin', 60, 0));
    expect(receiptLabel(list, group)).toEqual({ key: 'k60', label: 'Seen', readers: ['alice', 'dave'] });
    // Two read up to 59 only, one delivered: for message 60 that is Delivered; for message 59 it would be Seen by 2.
    const lagging = rc(member('alice', 60, 59), member('carol', 60, 59), member('dave', 60, 0));
    expect(receiptLabel(list, lagging)).toEqual({ key: 'k60', label: 'Delivered', readers: [] });
    expect(receiptLabel([row(59)], lagging)).toEqual({ key: 'k59', label: 'Seen', readers: ['alice', 'carol'] });
  });

  it('label never goes back when an older receipt arrives', () => {
    const list = [row(60)];
    let shown = mergeReceipts(null, rc(member('alice', 60, 60, 100)));
    expect(receiptLabel(list, shown)?.label).toBe('Seen');
    // A late snapshot with read 50 (and a member that is missing) cannot take the tick back.
    shown = mergeReceipts(shown, rc(member('alice', 50, 50, 50)));
    expect(receiptLabel(list, shown)?.label).toBe('Seen');
    expect(shown).toEqual(rc(member('alice', 60, 60, 100)));
    shown = mergeReceipts(shown, rc(member('alice', 70, 0, null), member('bob2', 3, 1)));
    expect(shown?.members).toEqual([member('alice', 70, 60, 100), member('bob2', 3, 3)].map((m) => (m.userId === 'bob2' ? member('bob2', 3, 1) : m)));
  });

  it('says nothing until the receipts are known', () => {
    expect(receiptLabel([row(1)], null)).toBeNull();
  });

  it('pending row shows no tick label; someone else\'s last message neither', () => {
    const receipts = rc(member('alice', 9, 9));
    expect(receiptLabel([row(1), row(2, { mine: false, sender: 'alice' })], receipts)).toBeNull();
    expect(receiptLabel([row(1), row(null, { state: 'pending', key: 'p' })], receipts)).toBeNull();
    expect(receiptLabel([row(1), row(null, { state: 'failed', key: 'f' })], receipts)).toBeNull();
  });

  it('same on web and desktop view models: one shape crosses both the worker schema and the IPC channel', () => {
    const wire = rc(member('alice', 4, 3, 1_700_000_000_000), member('carol', 2, 0, null));
    expect(WebReceipts.parse(wire)).toEqual(wire);
    expect(chatReceipts.response.parse({ receipts: wire })).toEqual({ receipts: wire });
    expect(() => WebReceipts.parse({ deliveredSeq: 1, readSeq: 1 })).toThrow();
    expect(() => chatReceipts.response.parse({ receipts: { deliveredSeq: 1, readSeq: 1 } })).toThrow();
  });
});

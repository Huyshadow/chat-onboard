// Zalo PC: only the conversation's last message, when it is mine and sent, says Sent, Delivered or Seen.
import { describe, expect, it } from 'vitest';
import { receiptLabel } from '../../src/renderer/features/chat/presentation/components/thread/MessageList';
import type { ThreadMessage } from '../../src/renderer/features/chat/presentation/utils/thread-message';

const row = (seq: number | null, over: Partial<ThreadMessage> = {}): ThreadMessage =>
  ({ key: `k${seq}`, clientMsgId: null, mine: true, seq, sender: 'bob', body: 'hi', ts: 0, state: 'sent', attachment: null, ...over });

describe('receiptLabel', () => {
  it('Sent, then Delivered, then Seen as the others get further', () => {
    const list = [row(1), row(2)];
    expect(receiptLabel(list, { deliveredSeq: 1, readSeq: 1 })).toEqual({ key: 'k2', label: 'Sent' });
    expect(receiptLabel(list, { deliveredSeq: 2, readSeq: 1 })).toEqual({ key: 'k2', label: 'Delivered' });
    expect(receiptLabel(list, { deliveredSeq: 2, readSeq: 2 })).toEqual({ key: 'k2', label: 'Seen' });
  });

  it('says nothing until the receipts are known', () => {
    expect(receiptLabel([row(1)], null)).toBeNull();
  });

  it('says nothing when the last message is someone else\'s, or mine still going out', () => {
    const receipts = { deliveredSeq: 9, readSeq: 9 };
    expect(receiptLabel([row(1), row(2, { mine: false, sender: 'alice' })], receipts)).toBeNull();
    expect(receiptLabel([row(1), row(null, { state: 'pending', key: 'p' })], receipts)).toBeNull();
    expect(receiptLabel([row(1), row(null, { state: 'failed', key: 'f' })], receipts)).toBeNull();
  });
});

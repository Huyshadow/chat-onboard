import { describe, expect, it } from 'vitest';
import { MAX_RENDERED, trimOldest, type ViewMessage } from '../../src/renderer/features/chat/application/history/history-model';
import { anchoredScrollTop, isNearBottom } from '../../src/renderer/features/chat/presentation/thread/scroll/scroll';

const sent = (seq: number): ViewMessage => ({ convId: 1, seq, clientMsgId: null, sender: 'a', body: `m${seq}`, ts: seq, mine: false, state: 'sent', attachment: null });
const pending = (id: string): ViewMessage => ({ convId: 1, seq: null, clientMsgId: id, sender: 'b', body: id, ts: 9, mine: true, state: 'pending', attachment: null });

describe('chat scrolling and chunked history', () => {
  it('counts as "at the bottom" within a small threshold', () => {
    expect(isNearBottom({ scrollTop: 560, clientHeight: 400, scrollHeight: 1000 })).toBe(true);
    expect(isNearBottom({ scrollTop: 400, clientHeight: 400, scrollHeight: 1000 })).toBe(false);
  });

  it('keeps the same message under the reader when older ones are prepended', () => {
    expect(anchoredScrollTop({ scrollTop: 10, scrollHeight: 1000 }, 1600)).toBe(610);
  });

  it(`trims the oldest sent messages to ${MAX_RENDERED}, never a pending one, and says more exist`, () => {
    const many = [...Array.from({ length: MAX_RENDERED + 20 }, (_, i) => sent(i + 1)), pending('p')];
    const { messages, trimmed } = trimOldest(many);
    expect(messages).toHaveLength(MAX_RENDERED + 1);
    expect(messages[0]!.seq).toBe(21);
    expect(messages.at(-1)!.clientMsgId).toBe('p');
    expect(trimmed).toBe(true);
    expect(trimOldest([sent(1)]).trimmed).toBe(false);
  });
});

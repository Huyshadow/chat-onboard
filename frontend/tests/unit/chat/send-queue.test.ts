import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSendQueue, type SendQueueRow } from '../../../src/chat/application/engine/send-queue';

const row = (id: number, overrides: Partial<SendQueueRow> = {}): SendQueueRow => ({
  clientMsgId: String(id), convId: 1, body: 'hello', ts: 1, status: 'pending', attempts: 0, ...overrides,
});

function setup() {
  const transmit = vi.fn<(convId: number, batch: SendQueueRow[]) => void>();
  const failed = vi.fn<(ids: string[]) => void>();
  const attempts = vi.fn<(id: string, count: number) => void>();
  const state = vi.fn();
  const queue = createSendQueue({
    transmit, failed, attempts, state,
    schedule(fn, ms) {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
  });
  const ack = (convId: number, batch: SendQueueRow[], reject?: string) => queue.answer(convId, {
    kind: 'ack', items: batch.map(({ clientMsgId }) => ({
      clientMsgId, status: clientMsgId === reject ? 'rejected' : 'ok',
    })),
  });
  const sent = (index: number) => transmit.mock.calls[index]![1].map((item) => item.clientMsgId);
  return { queue, transmit, failed, attempts, state, ack, sent };
}

describe('per-chat send queue', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('coalesces 16 rows into 12 and 4 and advances immediately on ACK', () => {
    const t = setup();
    t.queue.online();
    for (let i = 1; i <= 16; i++) t.queue.add(row(i));
    vi.advanceTimersByTime(0);
    expect(t.transmit).toHaveBeenCalledTimes(1);
    expect(t.sent(0)).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 1)));
    t.ack(1, t.transmit.mock.calls[0]![1]);
    expect(t.sent(1)).toEqual(['13', '14', '15', '16']);
    expect(t.queue.pending(1)).toBe(4);
  });

  it('caps bytes using UTF-8 wire JSON and never sends a single oversized row', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1, { body: '猫'.repeat(11_000) }));
    t.queue.add(row(2, { body: '猫'.repeat(11_000) }));
    t.queue.add(row(3, { body: '猫'.repeat(22_000) }));
    vi.advanceTimersByTime(0);
    expect(t.sent(0)).toEqual(['1']);
    t.ack(1, t.transmit.mock.calls[0]![1]);
    expect(t.sent(1)).toEqual(['2']);
    t.ack(1, t.transmit.mock.calls[1]![1]);
    expect(t.failed).toHaveBeenCalledWith(['3']);
    expect(t.transmit).toHaveBeenCalledTimes(2);
  });

  it('isolates one in-flight batch and a rate-limit timer per chat', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1));
    t.queue.add(row(2));
    t.queue.add(row(3, { convId: 2 }));
    vi.advanceTimersByTime(0);
    expect(t.transmit.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    t.queue.answer(1, { kind: 'rate_limited', retryAfterMs: 800 });
    t.queue.add(row(4));
    t.queue.add(row(5, { convId: 2 }));
    t.ack(2, t.transmit.mock.calls[1]![1]);
    expect(t.sent(2)).toEqual(['5']);
    vi.advanceTimersByTime(799);
    expect(t.transmit).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(t.sent(3)).toEqual(['1', '2']);
    expect(t.attempts).not.toHaveBeenCalled();
  });

  it('reports retry_after with the rate_limited state, for the v1/6 toast (R3)', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1));
    vi.advanceTimersByTime(0);
    t.queue.answer(1, { kind: 'rate_limited', retryAfterMs: 4_000 });
    expect(t.state).toHaveBeenLastCalledWith(1, 'rate_limited', 4_000);
  });

  it('reuses the batch on each ACK timeout and fails at five online failures', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1));
    vi.advanceTimersByTime(0);
    for (const [index, delay] of [1_000, 2_000, 5_000, 10_000].entries()) {
      vi.advanceTimersByTime(10_000 + delay - 1);
      expect(t.transmit).toHaveBeenCalledTimes(index + 1);
      vi.advanceTimersByTime(1);
      expect(t.sent(index + 1)).toEqual(['1']);
    }
    vi.advanceTimersByTime(10_000);
    expect(t.attempts.mock.calls).toEqual([1, 2, 3, 4, 5].map((n) => ['1', n]));
    expect(t.failed).toHaveBeenCalledWith(['1']);
    expect(t.queue.pending(1)).toBe(0);
  });

  it('pauses the ACK timer offline, resends the same rows, and only counts an explicit retry', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1));
    vi.advanceTimersByTime(0);
    t.queue.offline();
    t.queue.add(row(2));
    vi.advanceTimersByTime(60_000);
    expect(t.attempts).not.toHaveBeenCalled();
    expect(t.state).toHaveBeenLastCalledWith(1, 'waiting_network');
    t.queue.online();
    expect(t.sent(1)).toEqual(['1']);
    t.queue.answer(1, { kind: 'retry' });
    expect(t.attempts).toHaveBeenCalledWith('1', 1);
    vi.advanceTimersByTime(1_000);
    expect(t.sent(2)).toEqual(['1']);
  });

  it('retires only the acknowledged batch and reports its rejected items', () => {
    const t = setup();
    t.queue.online();
    t.queue.add(row(1));
    t.queue.add(row(2));
    vi.advanceTimersByTime(0);
    t.ack(1, [row(9)]);
    expect(t.queue.pending(1)).toBe(2);
    t.ack(1, t.transmit.mock.calls[0]![1], '2');
    expect(t.failed).toHaveBeenCalledWith(['2']);
    expect(t.queue.pending(1)).toBe(0);
  });

  it('skips uploads, keeps recall alone, and waits for held rows to be released', () => {
    const t = setup();
    t.queue.hold(['1']);
    t.queue.online();
    t.queue.add(row(1));
    t.queue.add(row(2, { status: 'uploading' }));
    t.queue.add(row(3));
    t.queue.add(row(4, { body: '', refSeq: 17 }));
    t.queue.add(row(5));
    vi.advanceTimersByTime(0);
    expect(t.sent(0)).toEqual(['3']);
    expect(t.queue.pending(1)).toBe(5);
    t.ack(1, t.transmit.mock.calls[0]![1]);
    expect(t.sent(1)).toEqual(['4']);
    t.ack(1, t.transmit.mock.calls[1]![1]);
    expect(t.sent(2)).toEqual(['5']);
    t.ack(1, t.transmit.mock.calls[2]![1]);
    t.queue.uploaded('2');
    t.queue.release();
    vi.advanceTimersByTime(0);
    expect(t.sent(3)).toEqual(['1', '2']);
  });
});

import { describe, expect, it } from 'vitest';
import { searchLoaded } from '../../../src/renderer/features/chat/presentation/conversations/loaded-search';
import type { ChatViewMessage } from '../../../src/shared/domain/chat-view';
import { MAX_CHAT_SEARCH_HITS } from '../../../src/shared/limits';

const msg = (convId: number, seq: number | null, body: string, over: Partial<ChatViewMessage> = {}): ChatViewMessage => ({
  key: seq === null ? `p:${convId}:${body}` : `${convId}:${seq}`, convId, seq, sender: 'bob', body, ts: (seq ?? 0) * 10, state: seq === null ? 'pending' : 'sent', attachment: null, ...over,
});

describe('searchLoaded', () => {
  it('finds accent-folded words across conversations', () => {
    const hits = searchLoaded([msg(1, 1, 'Học tiếng Việt mỗi ngày'), msg(2, 1, 'tiếng Anh'), msg(2, 2, 'VIỆT NAM')], 'tieng viet');
    expect(hits).toEqual([{ convId: 1, seq: 1, sender: 'bob', body: 'Học tiếng Việt mỗi ngày', ts: 10 }]);
    expect(searchLoaded([msg(1, 1, 'Học tiếng Việt'), msg(2, 2, 'VIỆT NAM')], 'VIET').map((h) => h.convId)).toEqual([2, 1]);
  });

  it('is newest first and capped at the limit', () => {
    const all = Array.from({ length: 120 }, (_, i) => msg(1 + (i % 3), i + 1, `needle ${i + 1}`));
    const hits = searchLoaded(all, 'needle');
    expect(hits).toHaveLength(MAX_CHAT_SEARCH_HITS);
    expect(hits[0]!.body).toBe('needle 120');
    expect(hits.map((h) => h.ts)).toEqual([...hits.map((h) => h.ts)].sort((a, b) => b - a));
    expect(searchLoaded(all, 'needle', 3).map((h) => h.body)).toEqual(['needle 120', 'needle 119', 'needle 118']);
  });

  it('a pending or failed message is not a hit', () => {
    const hits = searchLoaded([msg(1, 1, 'ping sent'), msg(1, null, 'ping pending'), msg(1, null, 'ping failed', { state: 'failed', key: 'f' })], 'ping');
    expect(hits.map((h) => h.body)).toEqual(['ping sent']);
  });

  it('a whitespace-only query returns []', () => {
    expect(searchLoaded([msg(1, 1, 'anything')], '   ')).toEqual([]);
    expect(searchLoaded([msg(1, 1, 'anything')], '')).toEqual([]);
  });

  it('a miss returns []', () => {
    expect(searchLoaded([msg(1, 1, 'hello')], 'goodbye')).toEqual([]);
  });

  it('searches 10,000 messages in under 200 ms', () => {
    const all = Array.from({ length: 10_000 }, (_, i) => msg(1 + (i % 20), i + 1, i % 1000 === 0 ? `Tiếng Việt số ${i}` : `ordinary message number ${i}`));
    const started = performance.now();
    const hits = searchLoaded(all, 'tieng viet');
    const took = performance.now() - started;
    expect(hits).toHaveLength(10);
    expect(hits[0]!.body).toBe('Tiếng Việt số 9000');
    expect(took).toBeLessThan(200);
  });
});

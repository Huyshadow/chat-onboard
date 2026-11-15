import { describe, expect, it } from 'vitest';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import type { ViewMessage } from '../../src/renderer/features/chat/application/history-model';
import { continuesGroup, GROUP_GAP_MS, rowKey } from '../../src/renderer/features/chat/presentation/utils/model';
import { fromChatViewMessage, fromViewMessage, type ThreadMessage } from '../../src/renderer/features/chat/presentation/utils/thread-message';

const view = (over: Partial<ViewMessage>): ViewMessage => ({
  convId: 1, seq: null, clientMsgId: null, sender: 'alice', body: 'hi', ts: 0, mine: false, state: 'sent', attachment: null, ...over,
});
const chat = (over: Partial<ChatViewMessage>): ChatViewMessage => ({
  key: 'k1', convId: 1, seq: null, sender: 'bob', body: 'hi', ts: 0, state: 'sent', attachment: null, ...over,
});

describe('fromViewMessage', () => {
  it('keys a pending row by its clientMsgId, the same key it keeps once sent', () => {
    const m = view({ clientMsgId: 'a', mine: true, state: 'pending' });
    expect(fromViewMessage(m)).toMatchObject({ key: 'c:a', clientMsgId: 'a', mine: true, state: 'pending' });
    expect(fromViewMessage(m).key).toBe(rowKey(m));
  });

  it('keys others\' rows by seq and gives them no clientMsgId', () => {
    expect(fromViewMessage(view({ seq: 7 }))).toMatchObject({ key: 's:7', clientMsgId: null, mine: false });
  });

  it('returns the same object for the same input, a new one for a changed copy', () => {
    const m = view({ clientMsgId: 'a', mine: true, state: 'uploading' });
    expect(fromViewMessage(m)).toBe(fromViewMessage(m));
    expect(fromViewMessage({ ...m, state: 'sent' })).not.toBe(fromViewMessage(m));
  });

  it('wraps an attachment as media, and gives null without one', () => {
    const attachment = { mediaId: 'm1', name: 'cat.png', size: 3, kind: 'image' as const };
    expect(fromViewMessage(view({ seq: 1, attachment })).attachment).toEqual({ kind: 'media', attachment });
    expect(fromViewMessage(view({ seq: 2 })).attachment).toBeNull();
  });
});

describe('fromChatViewMessage', () => {
  it('marks your own failed row as mine, retryable by key, with its attachment drawn elsewhere', () => {
    expect(fromChatViewMessage(chat({ state: 'failed', attachment: { mediaId: null, name: 'cat.png', size: 3, kind: 'image' } }), 'bob')).toEqual({
      key: 'k1', clientMsgId: 'k1', mine: true, sender: 'bob', body: 'hi', ts: 0, state: 'failed',
      attachment: { kind: 'elsewhere', name: 'cat.png' },
    });
  });

  it('marks nothing as mine before sign-in completes (user null)', () => {
    expect(fromChatViewMessage(chat({}), null)).toMatchObject({ mine: false, clientMsgId: null });
  });

  it('keeps a failed row retryable while the user is not known yet', () => {
    expect(fromChatViewMessage(chat({ state: 'failed' }), null)).toMatchObject({ mine: false, clientMsgId: 'k1' });
  });

  it('gives others\' sent rows no clientMsgId', () => {
    expect(fromChatViewMessage(chat({ sender: 'alice', seq: 3 }), 'bob')).toMatchObject({ mine: false, clientMsgId: null, attachment: null });
  });
});

describe('continuesGroup on ThreadMessage', () => {
  const row = (ts: number): ThreadMessage => ({ key: `s:${ts}`, clientMsgId: null, mine: false, sender: 'alice', body: '', ts, state: 'sent', attachment: null });

  it('continues a run within the gap and breaks it past the gap', () => {
    expect(continuesGroup([row(0), row(60_000)], 1)).toBe(true);
    expect(continuesGroup([row(0), row(GROUP_GAP_MS + 1)], 1)).toBe(false);
  });
});

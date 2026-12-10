import { describe, expect, it } from 'vitest';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import type { ViewMessage } from '../../src/renderer/features/chat/application/history/history-model';
import { continuesGroup, GROUP_GAP_MS, rowKey } from '../../src/renderer/features/chat/presentation/shared/model';
import { fromChatViewMessage, fromViewMessage, keepSame, keepUnchanged, type ThreadMessage } from '../../src/renderer/features/chat/presentation/thread/messages/thread-message';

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
  it('keys a send of mine by its request key, from the bubble drawn on Send to the row the Worker saved', () => {
    const drawn = fromChatViewMessage(chat({ key: 'l:req-1', requestKey: 'req-1', sender: 'bob', state: 'pending' }), 'bob');
    const saved = fromChatViewMessage(chat({ key: '1700000000001', requestKey: 'req-1', sender: 'bob', state: 'pending' }), 'bob');
    expect(saved.key).toBe(drawn.key);
    // Retry and progress still go by the Worker's id.
    expect(saved.clientMsgId).toBe('1700000000001');
  });

  it('marks your own failed row as mine, retryable by key, with its attachment drawn as media', () => {
    const attachment = { mediaId: null, name: 'cat.png', size: 3, kind: 'image' as const };
    expect(fromChatViewMessage(chat({ state: 'failed', attachment }), 'bob')).toEqual({
      key: 'k1', clientMsgId: 'k1', mine: true, sender: 'bob', body: 'hi', ts: 0, state: 'failed',
      attachment: { kind: 'media', attachment },
    });
  });

  it('draws an attachment as media, keeping mediaId null while it uploads', () => {
    const uploading = { mediaId: null, name: 'a.pdf', size: 9, kind: 'file' as const };
    expect(fromChatViewMessage(chat({ state: 'uploading', sender: 'bob', attachment: uploading }), 'bob').attachment).toEqual({ kind: 'media', attachment: uploading });
    const sent = { mediaId: 'm1', name: 'a.pdf', size: 9, kind: 'file' as const };
    expect(fromChatViewMessage(chat({ seq: 2, attachment: sent }), 'bob').attachment).toEqual({ kind: 'media', attachment: sent });
  });

  it('takes the kind from the mime the Worker saw, never from the name', async () => {
    const { attachmentKind } = await import('../../src/shared/media');
    // The Worker builds the view attachment from the mime; an .png name with an svg mime is not drawn inline.
    const kind = attachmentKind('image/svg+xml');
    const view = fromChatViewMessage(chat({ seq: 2, attachment: { mediaId: 'm1', name: 'evil.png', size: 9, kind } }), 'bob');
    expect(kind).toBe('file');
    expect(view.attachment).toEqual({ kind: 'media', attachment: { mediaId: 'm1', name: 'evil.png', size: 9, kind: 'file' } });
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

describe('keepUnchanged', () => {
  const reacts = (count: number): ChatViewMessage['reacts'] => ({ rows: [{ userId: 'alice', reactKey: 'heart', count }], pending: false, failed: false });
  // Every snapshot from the chat Worker is a structured clone: equal data, new objects.
  const snapshot = (heart: number) => structuredClone([
    fromChatViewMessage(chat({ key: 'a', seq: 1 }), 'bob'),
    fromChatViewMessage(chat({ key: 'b', seq: 2, reacts: reacts(heart) }), 'bob'),
  ]);

  it('gives back the previous object for a message whose data did not change, a new one where it did', () => {
    const first = keepUnchanged(new Map(), snapshot(1));
    const next = keepUnchanged(new Map(first.map((m) => [m.key, m])), snapshot(2));
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
    expect(next[1]!.reacts).toEqual(reacts(2));
  });

  it('a message that is equal in every field is the same object, nested reacts included', () => {
    const first = keepUnchanged(new Map(), snapshot(1));
    const again = keepUnchanged(new Map(first.map((m) => [m.key, m])), snapshot(1));
    expect(again[0]).toBe(first[0]);
    expect(again[1]).toBe(first[1]);
  });

  it('a field added or removed is a change', () => {
    const [plain] = keepUnchanged(new Map(), [fromChatViewMessage(chat({ key: 'a', seq: 1 }), 'bob')]);
    const [reacted] = keepUnchanged(new Map([['a', plain!]]), [fromChatViewMessage(chat({ key: 'a', seq: 1, reacts: reacts(1) }), 'bob')]);
    expect(reacted).not.toBe(plain);
    const [back] = keepUnchanged(new Map([['a', reacted!]]), [fromChatViewMessage(chat({ key: 'a', seq: 1 }), 'bob')]);
    expect(back).not.toBe(reacted);
  });
});

describe('keepSame', () => {
  // Every online status event reads the react library again: equal data in a new object would re-render every row that
  // reads it through a context (the picker, the icons), whatever its memo says.
  it('hands back the held value while the data is the same, and the new one when it changed', () => {
    const held = { catalogue: [{ key: 'like' }], uploads: [] as { id: string }[] };
    expect(keepSame(held, { catalogue: [{ key: 'like' }], uploads: [] })).toBe(held);
    const next = { catalogue: [{ key: 'like' }, { key: 'heart' }], uploads: [] };
    expect(keepSame(held, next)).toBe(next);
    expect(keepSame(undefined, next)).toBe(next);
  });
});

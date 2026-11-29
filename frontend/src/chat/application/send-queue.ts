import type { UnsentRow } from '@shared/domain/chat-domain';
import { ACK_TIMEOUT_MS, BATCH_BYTES, BATCH_MAX, MAX_FAILS, RESEND_LADDER } from '@shared/limits';

export { ACK_TIMEOUT_MS, BATCH_BYTES, BATCH_MAX, MAX_FAILS, RESEND_LADDER } from '@shared/limits';

export type SendQueueRow = UnsentRow & { refSeq?: number };
export type SendOutcome =
  | { kind: 'ack'; items: { clientMsgId: string; status: 'ok' | 'dup' | 'rejected'; code?: string }[] }
  | { kind: 'rate_limited'; retryAfterMs: number }
  | { kind: 'retry' };

export type SendState = 'idle' | 'sending' | 'waiting_network' | 'rate_limited' | 'retrying';
type Wait = 'ack' | 'rate_limit' | 'retry';

export interface SendQueueDeps {
  transmit(convId: number, batch: SendQueueRow[]): void;
  failed(clientMsgIds: string[]): void;
  attempts(clientMsgId: string, count: number): void;
  /** `retryAfterMs` comes with `rate_limited`: how long this chat is paused. */
  state(convId: number, state: SendState, retryAfterMs?: number): void;
  schedule(fn: () => void, ms: number): () => void;
}

interface ChatQueue {
  convId: number;
  rows: Map<string, SendQueueRow>;
  batch: SendQueueRow[];
  state: SendState;
  kick?: () => void;
  wait?: { kind: Wait; cancel(): void };
}

/** The SendItem fields charged by the server. Attachment metadata is filled with Go's zero values when absent. */
export function sendBatchItem(row: SendQueueRow) {
  const attachment = row.attachment;
  return {
    client_msg_id: row.clientMsgId,
    body: row.body,
    ...(attachment?.mediaId && {
      attachment: { media_id: attachment.mediaId, name: attachment.name, size: 0, mime: '', sha256: '' },
    }),
    ...(row.refSeq !== undefined && { kind: 'recall', ref_seq: row.refSeq }),
  };
}

const encoder = new TextEncoder();
function itemBytes(row: SendQueueRow): number {
  // Go's encoding/json escapes HTML punctuation and line separators when computing its limit.
  const json = JSON.stringify(sendBatchItem(row)).replace(/[<>&\u2028\u2029]/g, (ch) =>
    '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  return encoder.encode(json).byteLength;
}

export function createSendQueue(deps: SendQueueDeps) {
  const chats = new Map<number, ChatQueue>();
  const rowsById = new Map<string, ChatQueue>();
  const held = new Set<string>();
  let connected = false;

  function state(chat: ChatQueue, next: SendState, retryAfterMs?: number) {
    if (chat.state === next) return;
    chat.state = next;
    if (retryAfterMs === undefined) deps.state(chat.convId, next);
    else deps.state(chat.convId, next, retryAfterMs);
  }

  function cancelWait(chat: ChatQueue) {
    chat.wait?.cancel();
    delete chat.wait;
  }

  function wait(chat: ChatQueue, kind: Wait, delay: number, ready: () => void) {
    cancelWait(chat);
    const cancel = deps.schedule(() => {
      if (chat.wait?.cancel !== cancel) return;
      delete chat.wait;
      ready();
    }, delay);
    chat.wait = { kind, cancel };
  }

  function retire(chat: ChatQueue, id: string) {
    chat.rows.delete(id);
    rowsById.delete(id);
    held.delete(id);
  }

  function takeBatch(chat: ChatQueue): SendQueueRow[] {
    const batch: SendQueueRow[] = [];
    let bytes = 0;
    for (const row of chat.rows.values()) {
      if (row.status !== 'pending' || held.has(row.clientMsgId)) continue;
      const size = itemBytes(row);
      if (size > BATCH_BYTES) {
        retire(chat, row.clientMsgId);
        deps.failed([row.clientMsgId]);
        continue;
      }
      const recall = row.refSeq !== undefined;
      if (batch.length > 0 && (recall || bytes + size > BATCH_BYTES)) break;
      batch.push(row);
      bytes += size;
      if (recall || batch.length === BATCH_MAX) break;
    }
    return batch;
  }

  function pump(chat: ChatQueue): void {
    if (!connected) {
      state(chat, chat.rows.size > 0 ? 'waiting_network' : 'idle');
      return;
    }
    if (chat.wait) {
      state(chat, { ack: 'sending', rate_limit: 'rate_limited', retry: 'retrying' }[chat.wait.kind] as SendState);
      return;
    }
    chat.batch = chat.batch.filter((row) => chat.rows.has(row.clientMsgId));
    if (chat.batch.length === 0) chat.batch = takeBatch(chat);
    if (chat.batch.length === 0 || chat.batch.some((row) => held.has(row.clientMsgId))) {
      state(chat, 'idle');
      if (chat.rows.size === 0) chats.delete(chat.convId);
      return;
    }
    wait(chat, 'ack', ACK_TIMEOUT_MS, () => retry(chat));
    state(chat, 'sending');
    try {
      deps.transmit(chat.convId, [...chat.batch]);
    } catch {
      retry(chat);
    }
  }

  function retry(chat: ChatQueue) {
    cancelWait(chat);
    if (!connected) return;
    const failed: string[] = [];
    const remaining: SendQueueRow[] = [];
    let maxAttempts = 0;
    for (const row of chat.batch) {
      if (!chat.rows.has(row.clientMsgId)) continue;
      const attempts = Math.min(row.attempts + 1, MAX_FAILS);
      deps.attempts(row.clientMsgId, attempts);
      if (attempts >= MAX_FAILS) {
        failed.push(row.clientMsgId);
        retire(chat, row.clientMsgId);
      } else {
        const updated = { ...row, attempts };
        chat.rows.set(row.clientMsgId, updated);
        remaining.push(updated);
        maxAttempts = Math.max(maxAttempts, attempts);
      }
    }
    chat.batch = remaining;
    if (failed.length > 0) deps.failed(failed);
    if (remaining.length > 0) {
      wait(chat, 'retry', RESEND_LADDER[maxAttempts - 1]!, () => pump(chat));
      state(chat, 'retrying');
    } else {
      pump(chat);
    }
  }

  // Coalesce adjacent submissions before the first transmit. An ACK starts its next batch immediately.
  function enqueue(chat: ChatQueue) {
    if (!connected) {
      pump(chat);
      return;
    }
    if (chat.wait || chat.kick) return;
    const cancel = deps.schedule(() => {
      if (chat.kick !== cancel) return;
      delete chat.kick;
      pump(chat);
    }, 0);
    chat.kick = cancel;
  }

  return {
    add(row: SendQueueRow) {
      if (row.status === 'failed') return;
      const oldChat = rowsById.get(row.clientMsgId);
      if (oldChat) {
        if (oldChat.convId === row.convId && oldChat.rows.get(row.clientMsgId)?.status === 'uploading') {
          oldChat.rows.set(row.clientMsgId, row);
          enqueue(oldChat);
        }
        return;
      }
      const chat = chats.get(row.convId) ?? { convId: row.convId, rows: new Map(), batch: [], state: 'idle' };
      chats.set(row.convId, chat);
      rowsById.set(row.clientMsgId, chat);
      chat.rows.set(row.clientMsgId, row);
      enqueue(chat);
    },
    uploaded(clientMsgId: string) {
      const chat = rowsById.get(clientMsgId);
      const row = chat?.rows.get(clientMsgId);
      if (!chat || row?.status !== 'uploading') return;
      chat.rows.set(clientMsgId, { ...row, status: 'pending' });
      enqueue(chat);
    },
    forget(clientMsgId: string) {
      const chat = rowsById.get(clientMsgId);
      if (!chat) return;
      retire(chat, clientMsgId);
      if (chat.batch.length > 0 && chat.batch.every((row) => !chat.rows.has(row.clientMsgId))) {
        cancelWait(chat);
        chat.batch = [];
      }
      enqueue(chat);
    },
    answer(convId: number, outcome: SendOutcome) {
      const chat = chats.get(convId);
      if (!chat || chat.batch.length === 0) return;
      if (outcome.kind === 'ack') {
        const byId = new Map(outcome.items.map((item) => [item.clientMsgId, item]));
        if (outcome.items.length !== chat.batch.length || chat.batch.some((row) => !byId.has(row.clientMsgId))) return;
        cancelWait(chat);
        const failed = chat.batch.filter((row) => byId.get(row.clientMsgId)?.status === 'rejected').map((row) => row.clientMsgId);
        for (const row of chat.batch) retire(chat, row.clientMsgId);
        chat.batch = [];
        if (failed.length > 0) deps.failed(failed);
        pump(chat);
      } else if (chat.wait?.kind === 'ack') {
        if (outcome.kind === 'retry') retry(chat);
        else {
          wait(chat, 'rate_limit', Math.max(0, outcome.retryAfterMs), () => pump(chat));
          state(chat, 'rate_limited', Math.max(0, outcome.retryAfterMs));
        }
      }
    },
    online() {
      if (connected) return;
      connected = true;
      for (const chat of chats.values()) pump(chat);
    },
    offline() {
      if (!connected) return;
      connected = false;
      for (const chat of chats.values()) {
        chat.kick?.();
        delete chat.kick;
        if (chat.wait?.kind !== 'rate_limit') cancelWait(chat);
        pump(chat);
      }
    },
    hold(clientMsgIds: string[]) {
      for (const id of clientMsgIds) held.add(id);
    },
    release() {
      held.clear();
      for (const chat of chats.values()) enqueue(chat);
    },
    pending(convId: number) {
      return chats.get(convId)?.rows.size ?? 0;
    },
  };
}

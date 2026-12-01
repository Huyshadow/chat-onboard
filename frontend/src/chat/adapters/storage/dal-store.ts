import type { Logger } from '@platform/logger';
import {
  dalAdvanceEventCursor, dalAppendPage, dalApplyReactChanges, dalApplyUpdates, dalClearCache, dalHistoryFrom, dalSaveHistory, dalReceipts, dalSaveReceipts, dalSaveServerOffset, dalSyncState, dalApplyReactSnapshots, dalMarkReactionPlayed, dalMembers, dalMessageReacts, dalUpsertMembers, dalConversations, dalEventCursor, dalLoad, dalReacts, dalSaveState, dalUpsertConversations, dalUpsertReacts,
  type ChatSnapshot,
} from '@shared/ipc/dal';
import type { AnyChannel, ResultOf } from '@shared/ipc/contract';
import type { PortClient } from '@shared/ipc/port-client';
import { MAX_DAL_CONVS, RECENT_REQUESTS } from '@shared/limits';
import type { AppendBatch, AppendResult, ChatPersistence, PersistenceSnapshot, SaveResult } from '@chat/application/persistence';
import type { ReactionStorage } from '@chat/application/reaction-storage';
import type { SyncStorage } from '@chat/application/sync-storage';
import { createAttachmentSourceRegistry, type AttachmentSourceRegistry } from '../media/attachment-source-registry';

export class DalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DalError';
  }
}

/**
 * Detached DAL adapter. Accepted writes share one queue so a later save cannot rewind an append; frame writes join
 * it too, so a frame lands after the append that stored its message. It is also the desktop's ReactionStorage.
 */
export async function openChatPersistence(dal: PortClient, log: Logger, sources: AttachmentSourceRegistry = createAttachmentSourceRegistry()): Promise<ChatPersistence & ReactionStorage & SyncStorage> {
  const loaded = await dal.call(dalLoad, undefined, crypto.randomUUID());
  if (!loaded.ok) throw new DalError(loaded.error.code, loaded.error.message);
  const current: PersistenceSnapshot = {
    convs: new Map(loaded.data.convs.map(({ convId, ...meta }) => [convId, { ...meta }])),
    outbox: new Map(loaded.data.outbox.map((entry) => [entry.clientMsgId, {
      clientMsgId: entry.clientMsgId,
      convId: entry.convId,
      body: entry.body,
      ts: entry.ts,
      state: entry.state,
      ...(entry.attachment && { attachment: { source: sources.register(entry.attachment.path), name: entry.attachment.name, size: entry.attachment.size, mime: entry.attachment.mime, ...(entry.attachment.sha256 && { sha256: entry.attachment.sha256 }), ...(entry.attachment.mediaId && { mediaId: entry.attachment.mediaId }) } }),
    }])),
    ids: { last: loaded.data.lastClientId, recent: new Map(loaded.data.recentRequests) },
  };
  let writes: Promise<unknown> = Promise.resolve();
  const copy = (value: PersistenceSnapshot): PersistenceSnapshot => ({
    convs: new Map([...value.convs].map(([id, state]) => [id, { ...state }])),
    outbox: new Map([...value.outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
    ids: { last: value.ids.last, recent: new Map(value.ids.recent) },
  });
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = writes.then(work, work);
    writes = result.then(() => undefined, () => undefined);
    return result;
  };
  const call = async <C extends AnyChannel>(channel: C, payload: unknown): Promise<ResultOf<C>> => {
    try { return await dal.call(channel, payload, crypto.randomUUID()); }
    catch { return { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true }, correlationId: '' } as ResultOf<C>; }
  };
  /** ReactionStorage rejects on failure (writeThrough stops that conversation's writes for the session). */
  const ask = async <C extends AnyChannel>(channel: C, payload: unknown): Promise<Extract<ResultOf<C>, { ok: true }>['data']> => {
    const reply = await call(channel, payload);
    if (!reply.ok) throw new DalError(reply.error.code, reply.error.message);
    return reply.data;
  };
  return {
    async load() { return copy(current); },
    append(batch: AppendBatch): Promise<AppendResult> {
      const captured = { ...batch, messages: batch.messages.map((message) => ({ ...message, ...(message.attachment && { attachment: { ...message.attachment } }) })), proposed: { ...batch.proposed } };
      return serialize(async () => {
        const reply = await call(dalAppendPage, { convId: captured.convId, messages: captured.messages, meta: { convId: captured.convId, ...captured.proposed } });
        if (!reply.ok) {
          log.error('chat.append_failed', { convId: captured.convId, count: captured.messages.length, code: reply.error.code });
          return { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision, ok: false };
        }
        return { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision, ok: true, committed: { ...captured.proposed } };
      });
    },
    save(snapshot: PersistenceSnapshot): Promise<SaveResult> {
      const captured = copy(snapshot);
      return serialize(async () => {
        if (captured.convs.size > MAX_DAL_CONVS) log.warn('chat.convs_capped', { dropped: captured.convs.size - MAX_DAL_CONVS, cap: MAX_DAL_CONVS });
        const outbox: ChatSnapshot['outbox'] = [];
        for (const entry of captured.outbox.values()) {
          const attachment = entry.attachment;
          if (!attachment) {
            outbox.push({ clientMsgId: entry.clientMsgId, convId: entry.convId, body: entry.body, ts: entry.ts, state: entry.state });
            continue;
          }
          const path = sources.resolve(attachment.source);
          if (!path) {
            log.error('chat.source_missing', { clientMsgId: entry.clientMsgId });
            return { ok: false };
          }
          outbox.push({ ...entry, attachment: { path, name: attachment.name, size: attachment.size, mime: attachment.mime, ...(attachment.sha256 && { sha256: attachment.sha256 }), ...(attachment.mediaId && { mediaId: attachment.mediaId }) } });
        }
        const payload: ChatSnapshot = { convs: [...captured.convs].slice(0, MAX_DAL_CONVS).map(([convId, c]) => ({ convId, cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq })), outbox, lastClientId: captured.ids.last, recentRequests: [...captured.ids.recent].slice(-RECENT_REQUESTS) };
        const reply = await call(dalSaveState, payload);
        if (!reply.ok) { log.error('chat.state_save_failed', { code: reply.error.code }); return { ok: false }; }
        return { ok: true };
      });
    },
    async flush() { await writes; },
    applyUpdates: (page) => serialize(async () => void (await ask(dalApplyUpdates, {
      messages: page.messages, syncedIds: [...page.syncedIds], pts: page.pts, ...(page.snapshot ? { snapshot: true } : {}),
      ...(page.readIds && { readIds: [...page.readIds] }), ...(page.recalls && { recalls: page.recalls }), ...(page.heads && { heads: page.heads }),
    }))),
    loadHistoryFrom: (convId) => serialize(async () => (await ask(dalHistoryFrom, { convId })).historyFrom),
    saveHistory: (convId, messages, historyFrom) => serialize(async () => void (await ask(dalSaveHistory, { convId, messages, historyFrom }))),
    loadPts: () => serialize(async () => (await ask(dalSyncState, undefined)).pts),
    loadServerOffset: () => serialize(async () => (await ask(dalSyncState, undefined)).serverOffset),
    saveServerOffset: (offsetMs) => serialize(async () => void (await ask(dalSaveServerOffset, { offsetMs }))),
    loadSyncedIds: () => serialize(async () => new Map((await ask(dalSyncState, undefined)).syncedIds)),
    saveReceipts: (rows) => serialize(async () => void (await ask(dalSaveReceipts, rows))),
    loadReceipts: () => serialize(() => ask(dalReceipts, undefined)),
    clearCacheKeepUnsent: () => serialize(async () => {
      await ask(dalClearCache, undefined);
      // conv_state is gone, so the cursors this adapter loaded at open are too.
      current.convs = new Map();
    }),
    eventCursor: (convId) => serialize(async () => (await ask(dalEventCursor, { convId })).cursor),
    advanceEventCursor: (convId, eventSeq) => serialize(async () => (await ask(dalAdvanceEventCursor, { convId, eventSeq })).cursor),
    messageReacts: (convId, seq) => serialize(() => ask(dalMessageReacts, { convId, seq })),
    markReactionPlayed: (convId, seq, rev) => serialize(async () => void (await ask(dalMarkReactionPlayed, { convId, seq, rev }))),
    applyReactChanges: (convId, changes, eventSeq) => serialize(async () => (await ask(dalApplyReactChanges, { convId, changes, eventSeq })).cursor),
    applyReactSnapshots: (convId, snapshots) => serialize(async () => void (await ask(dalApplyReactSnapshots, { convId, snapshots }))),
    upsertMembers: (convId, rows) => serialize(async () => void (await ask(dalUpsertMembers, { convId, rows }))),
    members: (convId) => serialize(() => ask(dalMembers, { convId })),
    upsertConversations: (rows) => serialize(async () => void (await ask(dalUpsertConversations, rows))),
    conversations: () => serialize(() => ask(dalConversations, undefined)),
    upsertReacts: (rows) => serialize(async () => void (await ask(dalUpsertReacts, rows))),
    reacts: () => serialize(() => ask(dalReacts, undefined)),
  };
}

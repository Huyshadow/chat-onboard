import { outboxOps, type AppendBatch, type AppendResult, type PersistenceSnapshot, type SaveResult } from '@chat/application/engine/persistence';
import { MAX_DAL_CONVS } from '@shared/limits';
import type { IndexedDbStore } from '../indexeddb-store';
import type { StoreContext } from './context';
import { appendPage, resolveOps, savePage } from './outbox-writes';
import { copy, readMaxClientMsgId, readUnsent } from './reads';

/** The outbox side: the snapshot (`load`/`save`), the append of sent pages, the write queue and my unsent rows. */
export function persistenceMethods(ctx: StoreContext): Pick<IndexedDbStore, 'load' | 'append' | 'save' | 'flush' | 'writeQueueStats' | 'writeBatch' | 'loadUnsent' | 'maxClientMsgId'> {
  const { db, keyRange, sources, log, account, epoch, state, serialize, writeQueue } = ctx;
  return {
    async load() { return copy(state.current); },
    append(batch: AppendBatch): Promise<AppendResult> {
      const captured: AppendBatch = { ...batch, messages: batch.messages.map((message) => ({ ...message, ...(message.attachment && { attachment: { ...message.attachment } }) })), proposed: { ...batch.proposed } };
      const identity = { batchId: captured.batchId, generation: captured.generation, observedConversationRevision: captured.observedConversationRevision };
      return serialize(async () => {
        const outcome = await appendPage(ctx, captured);
        if (outcome === 'ok') return { ...identity, ok: true, committed: { ...captured.proposed } };
        if (outcome === 'fenced') log.warn('chat.writer_fenced', { epoch });
        else log.error('chat.append_failed', { convId: captured.convId, count: captured.messages.length, code: 'E_IDB' });
        return { ...identity, ok: false };
      });
    },
    save(snapshot: PersistenceSnapshot): Promise<SaveResult> {
      const captured = copy(snapshot);
      return serialize(async (): Promise<SaveResult> => {
        if (captured.convs.size > MAX_DAL_CONVS) log.warn('chat.convs_capped', { dropped: captured.convs.size - MAX_DAL_CONVS, cap: MAX_DAL_CONVS });
        const ops = resolveOps(ctx, outboxOps(state.committedOutbox, captured.outbox));
        if (!ops) return { ok: false };
        const convRows = [...captured.convs].slice(0, MAX_DAL_CONVS).map(([convId, c]) => ({ convId, cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq }));
        const outcome = await savePage(ctx, convRows, ops);
        if (outcome !== 'ok') {
          if (outcome === 'fenced') log.warn('chat.writer_fenced', { epoch });
          else log.error('chat.state_save_failed', { code: outcome === 'quota' ? 'E_QUOTA' : 'E_IDB' });
          return outcome === 'quota' ? { ok: false, quota: true } : { ok: false };
        }
        // Only a committed save changes what load() returns.
        state.committedOutbox = captured.outbox;
        state.current = {
          convs: new Map([...captured.convs].slice(0, MAX_DAL_CONVS)),
          outbox: captured.outbox,
          ids: { last: captured.ids.last, recent: new Map(captured.ids.recent) },
        };
        return { ok: true };
      });
    },
    async flush() { await writeQueue.flush(); await ctx.idle(); },
    writeQueueStats: () => writeQueue.stats(),
    async writeBatch(ops) {
      const resolved = resolveOps(ctx, ops);
      if (!resolved) throw new Error('An attachment source is not known');
      await Promise.all(resolved.map((op) => writeQueue.push(op)));
    },
    async loadUnsent() {
      await writeQueue.flush().catch(() => undefined);
      return serialize(() => readUnsent(db, keyRange, sources, account));
    },
    maxClientMsgId(device) {
      return serialize(() => readMaxClientMsgId(db, keyRange, account, device));
    },
  };
}

import type { ChatEngine } from './chat-engine';
import type { EngineCore } from './engine-core';
import { StorageFull, type OutboxEntry } from './persistence';

/** The outbox operations: admitting a message and saving it, upload outcomes, discard, retry and the attachment hash. */
export function createOutboxOps(core: EngineCore): Pick<ChatEngine, 'submit' | 'notSaved' | 'uploaded' | 'uploadFailed' | 'discard' | 'retry' | 'recordAttachmentHash'> {
  const { live, deps, outbox, recovered, acked, confirmed, unsaved, undurable, hashSaves, sendQueue, isCurrent, syncSendRow } = core;
  function persistAttachmentOutcome(entry: OutboxEntry, previous: OutboxEntry): boolean | Promise<boolean> {
    unsaved.add(entry.clientMsgId);
    const finish = (outcome: unknown) => {
      if (!isCurrent() || outbox.get(entry.clientMsgId) !== entry) return false;
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (failed) {
        // The coordinator retains this outcome and retries its durability write.
        entry.state = previous.state;
        entry.attachment = previous.attachment;
      }
      unsaved.delete(entry.clientMsgId);
      deps.changed(entry.convId);
      if (!failed) syncSendRow(entry);
      return !failed;
    };
    try {
      const saved = deps.persistState();
      if (saved instanceof Promise) return saved.then(finish, () => finish(false));
      return finish(saved);
    } catch { return finish(false); }
  }

  return {
    async submit(e, refused, held) {
      if (!isCurrent()) return false;
      if (held && !live.gateOpen && !outbox.has(e.clientMsgId)) {
        recovered.add(e.clientMsgId);
        sendQueue.hold([e.clientMsgId]);
      }
      // The page may retry a send it saw time out; the id makes that a no-op instead of a duplicate.
      if (confirmed.has(e.clientMsgId)) return true;
      const existing = outbox.get(e.clientMsgId);
      if (existing && !unsaved.has(e.clientMsgId)) return true;
      if (!existing) {
        outbox.set(e.clientMsgId, { ...e, ...(e.attachment && { attachment: { ...e.attachment } }), state: e.attachment && !e.attachment.mediaId ? 'uploading' : 'pending' });
        unsaved.add(e.clientMsgId);
      }
      // This save writes the whole outbox, so it also covers rows an earlier save lost.
      const covers = [...undurable];
      const saved = deps.persistState();
      deps.changed(e.convId);
      const admitted = outbox.get(e.clientMsgId);
      if (admitted && !e.attachment) syncSendRow(admitted);
      let outcome: unknown = saved;
      if (saved instanceof Promise) {
        try { outcome = await saved; } catch { outcome = false; }
      }
      if (e.attachment && outcome !== null && typeof outcome === 'object' && 'quota' in outcome && outcome.quota === true && unsaved.has(e.clientMsgId)) {
        // No room for the file (a browser refusing it): an attachment waits for its save, so it was never sent. Take
        // it back out, or every later save would carry it and be refused too. A text message is already out and
        // takes the not-saved path below.
        outbox.delete(e.clientMsgId);
        unsaved.delete(e.clientMsgId);
        refused?.();
        deps.persistState();
        deps.changed(e.convId);
        throw new StorageFull();
      }
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (!isCurrent()) return false;
      unsaved.delete(e.clientMsgId);
      const entry = outbox.get(e.clientMsgId);
      if (failed) {
        if (e.attachment) return false;
        // Cases 1 and 3: the SEND is out (or goes out on the next connect); the row lives in memory until then.
        if (entry) {
          undurable.add(e.clientMsgId);
          deps.changed(e.convId);
        }
        return true;
      }
      for (const id of covers) undurable.delete(id);
      if (undurable.delete(e.clientMsgId)) deps.changed(e.convId);
      // Sent beside its save (proposal cases 1-3): its ACK may have come first and taken it out of the outbox.
      deps.stage?.(entry ?? { ...e, state: 'pending' }, 'saved', { convId: e.convId });
      // An acked row stays in the outbox until its message is saved; the send queue has let it go, so adding it again would SEND it twice.
      if (entry && !acked.has(e.clientMsgId)) syncSendRow(entry);
      return true;
    },

    notSaved: (clientMsgId) => undurable.has(clientMsgId),

    uploaded(clientMsgId, mediaId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry?.attachment || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, attachment: { ...entry.attachment } };
      entry.attachment.mediaId = mediaId;
      entry.state = 'pending';
      return persistAttachmentOutcome(entry, previous);
    },

    uploadFailed(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) };
      entry.state = 'failed';
      return persistAttachmentOutcome(entry, previous);
    },

    discard(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      outbox.delete(clientMsgId);
      undurable.delete(clientMsgId);
      recovered.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      return true;
    },

    retry(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      entry.state = entry.attachment && !entry.attachment.mediaId ? 'uploading' : 'pending';
      delete entry.attempts;
      deps.persistState();
      deps.changed(entry.convId);
      syncSendRow(entry);
      return true;
    },

    async recordAttachmentHash(clientMsgId, sha256) {
      if (!isCurrent()) return false;
      const pending = hashSaves.get(clientMsgId);
      if (pending) return pending.sha256 === sha256 ? pending.promise : false;
      const entry = outbox.get(clientMsgId);
      const attachment = entry?.attachment;
      if (!entry || !attachment) return false;
      if (attachment.sha256) return attachment.sha256 === sha256;
      const promise = (async () => {
        let outcome: unknown;
        try { outcome = await deps.persistState({ clientMsgId, sha256 }); } catch { return false; }
        if (outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false)) return false;
        if (!isCurrent() || outbox.get(clientMsgId) !== entry || entry.attachment !== attachment || entry.state !== 'uploading') return false;
        attachment.sha256 = sha256;
        deps.changed(entry.convId);
        return true;
      })();
      hashSaves.set(clientMsgId, { sha256, promise });
      try { return await promise; } finally { hashSaves.delete(clientMsgId); }
    },
  };
}

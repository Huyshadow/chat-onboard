import type { DatabaseSync } from 'node:sqlite';
import { MAX_CHAT_BODY } from '@shared/limits';
import { aad } from '../crypto/aad';
import { open, seal } from '../crypto/crypto';

function requireConvId(convId: number): void {
  if (!Number.isSafeInteger(convId) || convId <= 0) throw new Error('invalid draft conversation');
}

function requireDraft(convId: number, text: string): void {
  requireConvId(convId);
  if (typeof text !== 'string' || text.length > MAX_CHAT_BODY) throw new Error('invalid draft text');
}

export function createDraftStore(db: DatabaseSync, key: Buffer, transaction: <T>(work: () => T) => T) {
  const select = db.prepare('SELECT text_enc FROM drafts WHERE conv_id = ?');
  const upsert = db.prepare('INSERT INTO drafts (conv_id, text_enc) VALUES (?, ?) ON CONFLICT (conv_id) DO UPDATE SET text_enc = excluded.text_enc');
  const remove = db.prepare('DELETE FROM drafts WHERE conv_id = ?');
  return {
    loadDraft(convId: number): { text: string } {
      requireConvId(convId);
      const row = select.get(convId) as { text_enc: Uint8Array } | undefined;
      return { text: row ? open(key, row.text_enc, aad.draft(convId)) : '' };
    },

    saveDraft(convId: number, text: string): { saved: true } {
      requireDraft(convId, text);
      return transaction(() => {
        if (text.length === 0) remove.run(convId);
        else upsert.run(convId, seal(key, text, aad.draft(convId)));
        return { saved: true };
      });
    },

    clearDrafts(): void {
      transaction(() => { db.exec('DELETE FROM drafts'); });
    },
  };
}

/**
 * Gate 4: called inside the transaction that first inserts a pending message row. The composer saved the text as the draft
 * before it emptied the box, so until this commit a crash brings the text back; after it the row holds the text and the
 * draft goes. Only the draft of the sent text: one typed after Send stays.
 */
export function createSentDraftDrop(db: DatabaseSync, key: Buffer) {
  const select = db.prepare('SELECT text_enc FROM drafts WHERE conv_id = ?');
  const remove = db.prepare('DELETE FROM drafts WHERE conv_id = ?');
  return (convId: number, body: string): void => {
    const row = select.get(convId) as { text_enc: Uint8Array } | undefined;
    if (row && open(key, row.text_enc, aad.draft(convId)).trim() === body.trim()) remove.run(convId);
  };
}

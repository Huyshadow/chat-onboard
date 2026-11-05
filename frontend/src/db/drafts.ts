import type { DatabaseSync } from 'node:sqlite';
import { MAX_CHAT_BODY } from '../shared/limits';
import { aad } from './adapters/crypto/aad';
import { open, seal } from './adapters/crypto/crypto';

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

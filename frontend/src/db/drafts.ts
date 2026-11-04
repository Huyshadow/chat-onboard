import type { DatabaseSync } from 'node:sqlite';
import { MAX_CHAT_BODY } from '../shared/limits';
import { aad } from './aad';
import { open, seal } from './crypto';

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
  const tombstone = db.prepare('INSERT OR IGNORE INTO draft_tombstones (conv_id) VALUES (?)');
  const removeTombstone = db.prepare('DELETE FROM draft_tombstones WHERE conv_id = ?');
  const hasTombstone = db.prepare('SELECT 1 FROM draft_tombstones WHERE conv_id = ?');
  const migration = db.prepare('SELECT complete FROM draft_migration WHERE id = 1');
  const complete = db.prepare('INSERT INTO draft_migration (id, complete) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET complete = 1');

  function legacyDraftState(): { complete: boolean } {
    return { complete: (migration.get() as { complete: number } | undefined)?.complete === 1 };
  }

  function finishImport(): void {
    complete.run();
    db.exec('DELETE FROM draft_tombstones');
  }

  return {
    loadDraft(convId: number): { text: string } {
      requireConvId(convId);
      const row = select.get(convId) as { text_enc: Uint8Array } | undefined;
      return { text: row ? open(key, row.text_enc, aad.draft(convId)) : '' };
    },

    saveDraft(convId: number, text: string): { saved: true } {
      requireDraft(convId, text);
      return transaction(() => {
        if (text.length === 0) {
          remove.run(convId);
          if (!legacyDraftState().complete) tombstone.run(convId);
        } else {
          upsert.run(convId, seal(key, text, aad.draft(convId)));
          removeTombstone.run(convId);
        }
        return { saved: true };
      });
    },

    importDrafts(rows: readonly { convId: number; text: string }[]): { accepted: number[] } {
      return transaction(() => {
        if (legacyDraftState().complete) throw new Error('legacy draft import is complete');
        const accepted = new Set<number>();
        for (const { convId, text } of rows) {
          requireDraft(convId, text);
          // An existing draft or durable deletion already supersedes the legacy source.
          if (!select.get(convId) && !hasTombstone.get(convId)) {
            if (text.length > 0) upsert.run(convId, seal(key, text, aad.draft(convId)));
            else tombstone.run(convId);
          }
          accepted.add(convId);
        }
        return { accepted: [...accepted] };
      });
    },

    legacyDraftState,

    finishLegacyDraftImport(): { complete: true } {
      return transaction(() => {
        finishImport();
        return { complete: true };
      });
    },

    clearDrafts(): void {
      transaction(() => {
        db.exec('DELETE FROM drafts');
        finishImport();
      });
    },
  };
}

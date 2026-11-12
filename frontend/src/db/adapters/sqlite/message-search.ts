import { setImmediate } from 'node:timers/promises';
import { ChatSearchHit } from '@shared/ipc/channels/chat';
import { CHAT_SEARCH_PAGE, MAX_CHAT_SEARCH_HITS } from '@shared/limits';
import { foldTerm } from '@shared/text/fold';
import { aad } from '../crypto/aad';
import { open } from '../crypto/crypto';
import type { QueryContext } from './queries';

interface SearchRow {
  conv_id: number;
  seq: number;
  sender: string;
  server_msg_id: string;
  body_enc: Uint8Array;
  ts: number;
}

/** Best-effort committed history: ordinary worker requests can run between pages. */
export async function searchMessages(q: QueryContext, query: string, signal: AbortSignal): Promise<{ hits: ChatSearchHit[] }> {
  signal.throwIfAborted();
  const words = foldTerm(query).trim().split(/\s+/).filter(Boolean);
  const hits: ChatSearchHit[] = [];
  if (words.length === 0) return { hits };
  let after: Pick<SearchRow, 'ts' | 'conv_id' | 'seq'> | undefined;
  let skipped = 0;
  try {
    while (hits.length < MAX_CHAT_SEARCH_HITS) {
      signal.throwIfAborted();
      const columns = "SELECT conv_id, message_seq AS seq, sender_user_id AS sender, server_msg_id, body_enc, created_at AS ts FROM messages WHERE state = 'acked'";
      const order = 'ORDER BY created_at DESC, conv_id DESC, message_seq DESC LIMIT ?';
      const rows = (after
        ? q.db.prepare(`${columns} AND (created_at, conv_id, message_seq) < (?, ?, ?) ${order}`).all(after.ts, after.conv_id, after.seq, CHAT_SEARCH_PAGE)
        : q.db.prepare(`${columns} ${order}`).all(CHAT_SEARCH_PAGE)) as unknown as SearchRow[];
      for (const r of rows) {
        try {
          const body = open(q.key, r.body_enc, aad.message({ convId: r.conv_id, seq: r.seq, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id }));
          const hit = ChatSearchHit.parse({ convId: r.conv_id, seq: r.seq, sender: r.sender, body, ts: r.ts });
          const folded = foldTerm(body);
          if (words.every((word) => folded.includes(word))) hits.push(hit);
        } catch {
          skipped += 1;
        }
        if (hits.length === MAX_CHAT_SEARCH_HITS) break;
      }
      if (hits.length === MAX_CHAT_SEARCH_HITS || rows.length < CHAT_SEARCH_PAGE) break;
      // Advance even when the final row could not be decrypted or validated.
      const last = rows.at(-1)!;
      after = { ts: last.ts, conv_id: last.conv_id, seq: last.seq };
      await setImmediate(undefined, { signal });
    }
    return { hits };
  } finally {
    if (skipped > 0) q.log.warn('db.row_unreadable', { table: 'messages', skipped });
  }
}

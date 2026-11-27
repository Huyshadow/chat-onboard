import { setImmediate } from 'node:timers/promises';
import { ChatSearchHit } from '@shared/ipc/channels/chat';
import { CHAT_SEARCH_PAGE, MAX_CHAT_SEARCH_HITS } from '@shared/limits';
import { foldTerm } from '@shared/text/fold';
import { aad } from '../crypto/aad';
import { open } from '../crypto/crypto';
import type { QueryContext } from './queries';

interface SearchRow {
  conv_id: number;
  server_id: number;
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
  let after: Pick<SearchRow, 'ts' | 'conv_id' | 'server_id'> | undefined;
  let skipped = 0;
  try {
    while (hits.length < MAX_CHAT_SEARCH_HITS) {
      signal.throwIfAborted();
      const columns = 'SELECT conv_id, server_id, sender, server_msg_id, body_enc, ts FROM messages';
      const rows = (after
        ? q.db.prepare(`${columns} WHERE status = 'sent' AND (ts, conv_id, server_id) < (?, ?, ?) ORDER BY ts DESC, conv_id DESC, server_id DESC LIMIT ?`).all(after.ts, after.conv_id, after.server_id, CHAT_SEARCH_PAGE)
        : q.db.prepare(`${columns} WHERE status = 'sent' ORDER BY ts DESC, conv_id DESC, server_id DESC LIMIT ?`).all(CHAT_SEARCH_PAGE)) as unknown as SearchRow[];
      for (const r of rows) {
        try {
          const body = open(q.key, r.body_enc, aad.message({ convId: r.conv_id, serverId: r.server_id, sender: r.sender, ts: r.ts, serverMsgId: r.server_msg_id }));
          const hit = ChatSearchHit.parse({ convId: r.conv_id, seq: r.server_id, sender: r.sender, body, ts: r.ts });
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
      after = { ts: last.ts, conv_id: last.conv_id, server_id: last.server_id };
      await setImmediate(undefined, { signal });
    }
    return { hits };
  } finally {
    if (skipped > 0) q.log.warn('db.row_unreadable', { table: 'messages', skipped });
  }
}

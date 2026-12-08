import type { ChatViewMessage } from '@shared/domain/chat-view';
import { MAX_CHAT_SEARCH_HITS } from '@shared/limits';
import { bodyMatcher } from '@shared/text/body-matcher';
import { foldTerm } from '@shared/text/fold';
import type { RailHit } from './rail-rows';

/** Searches the messages the page already holds, as the desktop searches its database: the same matcher, newest first,
 * at most `limit` hits. A message with no `seq` (pending or failed) is not on the server yet and is not a hit. */
export function searchLoaded(messages: readonly ChatViewMessage[], query: string, limit = MAX_CHAT_SEARCH_HITS): RailHit[] {
  const match = bodyMatcher(query);
  if (!match) return [];
  const hits: RailHit[] = [];
  for (const m of messages) {
    if (m.seq === null || !match(foldTerm(m.body))) continue;
    hits.push({ convId: m.convId, seq: m.seq, sender: m.sender, body: m.body, ts: m.ts });
  }
  return hits.sort((a, b) => b.ts - a.ts || b.seq - a.seq || a.convId - b.convId).slice(0, limit);
}

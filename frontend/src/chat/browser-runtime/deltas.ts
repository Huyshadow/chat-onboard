import type { MessageReacts, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatViewMessage } from '@shared/domain/chat-view';
import { CHAT_PAGE } from '@shared/limits';
import { WEB_SESSION_LIMITS } from '@chat/application/session/web-session';
import type { RuntimeContext } from './context';
import type { Holding } from './holding';
import { postReceipts, postUnread, refreshUnread } from './posts';
import { conversationList, conversationPage, mapSent, pendingOf, snapshotOf } from './views';

/** Bursts of `changed` collapse into one read of the store: one delta per interval, not one per message. */
export const DELTA_COALESCE_MS = 20;

const SENT_KEYS_KEPT = 1_000;
const SEQS_KEPT = 2_000;

/**
 * Messages and outbox changes the page does not have yet for one conversation, or null when it must be re-snapshotted.
 * A reaction changes an older message without a new `seq`: the messages whose set was just saved (`reactDirty`) are
 * read again, so the page gets their rows and rev.
 */
async function conversationDelta(rt: RuntimeContext, h: Holding, convId: number): Promise<{ upsert: ChatViewMessage[]; remove: string[] } | null> {
  const view = h.convs.get(convId)!;
  const fresh: StoredMessage[] = [];
  const stored = new Map<number, MessageReacts>();
  const dirty = h.reactDirty.get(convId) ?? new Set<number>();
  h.reactDirty.delete(convId);
  let beforeSeq: number | undefined;
  // Within the range the page shows (its oldest known seq up), a stored row it lacks is a filled hole.
  let floor = Number.POSITIVE_INFINITY;
  for (const seq of view.seqs) floor = Math.min(floor, seq);
  const owed = (seq: number) => seq > view.lastSeq || (seq > floor && !view.seqs.has(seq));
  for (;;) {
    const page = await h.store!.readHistory(convId, { limit: CHAT_PAGE, ...(beforeSeq !== undefined && { beforeSeq }) });
    for (const [seq, r] of page.reacts ?? []) if (owed(seq)) stored.set(seq, r);
    fresh.unshift(...page.messages.filter((m) => owed(m.serverId)));
    if (fresh.length > WEB_SESSION_LIMITS.snapshotMessages) return null;
    const oldest = page.messages[0];
    if (!oldest || oldest.serverId <= Math.min(view.lastSeq, floor) || !page.hasMore) break;
    beforeSeq = oldest.serverId;
  }
  const upsert = fresh.map((m) => mapSent(m, stored.get(m.serverId)));
  // Rows the page already shows whose reactions changed: read each (the newest row at or below its seq is it).
  const refreshed = new Set(fresh.map((m) => m.serverId));
  const reactionDeltas = await Promise.all([...dirty].filter((seq) => !refreshed.has(seq) && view.seqs.has(seq)).map(async (seq) => {
    const one = await h.store!.readHistory(convId, { limit: 1, beforeSeq: seq + 1 });
    const m = one.messages.find((x) => x.serverId === seq);
    return m ? mapSent(m, one.reacts?.get(seq)) : null;
  }));
  for (const message of reactionDeltas) if (message) upsert.push(message);
  for (const m of upsert) if (m.seq !== null && !m.key.includes(':')) view.sentKeys.add(m.key);
  for (const m of upsert) if (m.seq !== null) view.seqs.add(m.seq);
  // Bounded: forgetting the oldest only raises the floor below which holes are not looked for.
  if (view.seqs.size > SEQS_KEPT) view.seqs = new Set([...view.seqs].sort((x, y) => x - y).slice(-SEQS_KEPT));
  if (view.sentKeys.size > SENT_KEYS_KEPT) for (const key of [...view.sentKeys].slice(0, view.sentKeys.size - SENT_KEYS_KEPT)) view.sentKeys.delete(key);
  const outbox = pendingOf(h, convId).filter((m) => !view.sentKeys.has(m.key));
  const remove: string[] = [];
  for (const m of outbox) {
    const shown = m.state;
    if (view.pending.get(m.key) === shown) continue;
    view.pending.set(m.key, shown);
    upsert.push(m);
  }
  const present = new Set(outbox.map((m) => m.key));
  for (const key of [...view.pending.keys()]) {
    if (present.has(key)) continue;
    view.pending.delete(key);
    // Acked: the sent message in this delta already replaces it under the same key.
    if (!view.sentKeys.has(key)) remove.push(key);
  }
  if (fresh.length > 0) view.lastSeq = Math.max(view.lastSeq, fresh[fresh.length - 1]!.serverId);
  return { upsert, remove };
}

async function runDeltas(rt: RuntimeContext, h: Holding) {
  h.cancelDelta = null;
  h.deltaRunning = true;
  try {
    const convIds = [...h.dirty].sort((a, b) => a - b);
    h.dirty.clear();
    const upsert: ChatViewMessage[] = [];
    const remove: string[] = [];
    let listChanged = false;
    for (const convId of convIds) {
      if (!h.convs.has(convId)) {
        h.convs.set(convId, { lastSeq: 0, pending: new Map(), sentKeys: new Set(), seqs: new Set() });
        listChanged = true;
      }
      const delta = await conversationDelta(rt, h, convId);
      if (h.closing) return;
      if (delta) {
        upsert.push(...delta.upsert);
        remove.push(...delta.remove);
        continue;
      }
      // Too much for one delta: the page gets this conversation's newest page instead.
      const byConv = { [convId]: await conversationPage(h, convId, h.resources?.engine.outbox.values() ?? []) };
      if (h.closing) return;
      rt.post({ type: 'snapshot', snapshot: snapshotOf(h, byConv), byConv });
    }
    if (upsert.length > 0 || remove.length > 0 || listChanged) {
      rt.post({ type: 'delta', upsert, remove, ...(listChanged && { conversations: conversationList(h) }) });
    }
    // A conversation new to the list only joins it here, after `changed` has counted without it.
    if (listChanged) postUnread(rt, h);
  } catch (err) {
    rt.log.error('chat.delta_failed', { err });
  } finally {
    h.deltaRunning = false;
    if (h.dirty.size > 0 && !h.closing) planDelta(rt, h);
  }
}

function planDelta(rt: RuntimeContext, h: Holding) {
  if (h.cancelDelta || h.deltaRunning) return;
  h.cancelDelta = rt.schedule(() => { void runDeltas(rt, h); }, DELTA_COALESCE_MS);
}

export function changed(rt: RuntimeContext, h: Holding, convId: number) {
  h.dirty.add(convId);
  planDelta(rt, h);
  if (h.receipts?.convId === convId) postReceipts(rt, h);
  void refreshUnread(rt, h);
}

// Plain history values and pure merge rules. Nothing here knows React, the DOM, IPC schemas or IndexedDB.

import type { ChatViewReacts } from '@shared/domain/chat-view';

export const PAGE = 50;
/** Messages kept in the DOM while reading the latest; older ones are re-fetched in pages on scroll-up. */
export const MAX_RENDERED = 150;

export interface ViewAttachment {
  /** null while the file is still uploading: the server has not named it yet. */
  mediaId: string | null;
  name: string;
  size: number;
  kind: 'image' | 'video' | 'file';
}

export interface ViewMessage {
  convId: number;
  seq: number | null;
  clientMsgId: string | null;
  sender: string;
  body: string;
  ts: number;
  mine: boolean;
  state: 'sent' | 'uploading' | 'pending' | 'failed';
  attachment: ViewAttachment | null;
  /**
   * Set only on a bubble drawn the moment Send is pressed, before the chat process has saved the row (proposal, send
   * flow: draw, save and SEND at once). It is the send's request key; the row from the database replaces the bubble.
   */
  localKey?: string;
  /** The reactions the database has for the message (absent when nobody reacted); the Page adds its overlay (§6.5). */
  reacts?: ChatViewReacts;
  /** The revision of that set (`reaction_rev`), when above 0: my +1 overlay goes once it is saved (D1). */
  reactionRev?: number;
}

export interface CachedRow {
  convId: number;
  seq: number;
  sender: string;
  body: string;
  ts: number;
  mine: boolean;
}

export function fromCache(m: CachedRow): ViewMessage {
  // The cache keeps text only; an attachment appears when the chat process's page replaces this a moment later.
  return { convId: m.convId, seq: m.seq, clientMsgId: null, sender: m.sender, body: m.body, ts: m.ts, mine: m.mine, state: 'sent', attachment: null };
}

/**
 * Sent messages are identified by seq; unsent ones by clientMsgId, and they always sort after the
 * history. `latest` is the newest page from the chat process: it is authoritative for its seq range
 * and for the pending tail, so a pending message that was ACKed in between disappears from the tail
 * instead of showing twice. When what is shown ends below the page with seqs missing in between,
 * keeping it would show a hole that "Load older" (which pages before the oldest shown) never fills,
 * so it is dropped and `gap` says older history remains.
 */
export function mergeLatest(current: readonly ViewMessage[], latest: readonly ViewMessage[]): { messages: ViewMessage[]; gap: boolean } {
  const sent = latest.filter((m) => m.seq !== null);
  const floor = sent.length > 0 ? sent[0]!.seq! : Number.POSITIVE_INFINITY;
  const pending = latest.filter((m) => m.seq === null);
  const shownSent = current.filter((m) => m.seq !== null);
  const newestShown = shownSent.at(-1)?.seq ?? null;
  if (newestShown !== null && Number.isFinite(floor) && newestShown < floor - 1) return { messages: [...sent, ...pending], gap: true };
  const older = shownSent.filter((m) => m.seq! < floor);
  return { messages: [...older, ...reuse(current, sent), ...reuse(current, pending)], gap: false };
}

const rowId = (m: ViewMessage) => (m.seq !== null ? `s${m.seq}` : `c${m.clientMsgId ?? m.localKey ?? ''}`);

function sameMessage(a: ViewMessage, b: ViewMessage): boolean {
  return a.convId === b.convId && a.seq === b.seq && a.clientMsgId === b.clientMsgId && a.sender === b.sender && a.body === b.body
    && a.ts === b.ts && a.mine === b.mine && a.state === b.state && a.localKey === b.localKey && a.reactionRev === b.reactionRev
    && (a.attachment === b.attachment || (a.attachment !== null && b.attachment !== null
      && a.attachment.mediaId === b.attachment.mediaId && a.attachment.name === b.attachment.name && a.attachment.size === b.attachment.size && a.attachment.kind === b.attachment.kind))
    && (a.reacts === b.reacts || (a.reacts !== undefined && b.reacts !== undefined && JSON.stringify(a.reacts) === JSON.stringify(b.reacts)));
}

/**
 * Every page from the chat process is a set of new objects, equal or not. A memoized MessageRow and the caches that
 * hang off a message (`createReactMerge`, `fromViewMessage`) go by identity, so a row whose data did not change keeps
 * the object it had: a reaction on one message re-renders that row, not the thread.
 */
function reuse(current: readonly ViewMessage[], fresh: readonly ViewMessage[]): ViewMessage[] {
  const shown = new Map(current.map((m) => [rowId(m), m]));
  return fresh.map((m) => {
    const old = shown.get(rowId(m));
    return old && sameMessage(old, m) ? old : m;
  });
}

/** "Load older": a page strictly before the oldest seq we show, prepended without duplicates. */
export function prependOlder(current: readonly ViewMessage[], older: readonly ViewMessage[]): ViewMessage[] {
  const known = new Set(current.filter((m) => m.seq !== null).map((m) => m.seq));
  return [...older.filter((m) => m.seq !== null && !known.has(m.seq)), ...current];
}

export function oldestSeq(messages: readonly ViewMessage[]): number | null {
  for (const m of messages) if (m.seq !== null) return m.seq;
  return null;
}

/**
 * While the reader is at the bottom, a long conversation keeps only the newest MAX_RENDERED sent
 * messages (plus every pending one). `trimmed` turns "Load older" back on: nothing is lost, it's in
 * the chat process and comes back a page at a time.
 */
export function trimOldest(messages: readonly ViewMessage[], max = MAX_RENDERED): { messages: ViewMessage[]; trimmed: boolean } {
  const sent = messages.filter((m) => m.seq !== null);
  if (sent.length <= max) return { messages: [...messages], trimmed: false };
  const floor = sent[sent.length - max]!.seq!;
  return { messages: messages.filter((m) => m.seq === null || m.seq >= floor), trimmed: true };
}

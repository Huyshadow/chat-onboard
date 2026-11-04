import type { ChatMessage, ChatStatus } from '../../../../shared/ipc/channels/chat';
import type { CachedMessage } from '../cache/cache-db';
import { chatStateCopy, migratingCopy } from './ui-copy';

export const PAGE = 50;

export type ViewMessage = Pick<ChatMessage, 'convId' | 'seq' | 'clientMsgId' | 'sender' | 'body' | 'ts' | 'mine' | 'state' | 'attachment'>;

export function identityOf(status: ChatStatus): string | null {
  return status.user && status.server ? `${status.user}@${status.server}` : null;
}

export function fromCache(m: CachedMessage): ViewMessage {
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
  return { messages: [...older, ...sent, ...pending], gap: false };
}

// A pending row has only its clientMsgId and keeps it after the ACK, so keying by it first keeps the row (and its
// <img>/<video>) mounted from pending to sent. Others' rows have only a seq. The prefixes keep a numeric
// clientMsgId from ever meeting a seq of the same digits.
export function rowKey(m: Pick<ViewMessage, 'seq' | 'clientMsgId'>): string {
  return m.clientMsgId !== null ? `c:${m.clientMsgId}` : `s:${m.seq}`;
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

// Within this gap, consecutive messages from one sender read as one block: no repeated avatar or name.
export const GROUP_GAP_MS = 5 * 60_000;

/** Whether message i only continues the previous one (same sender, sent state, a few minutes apart). */
export function continuesGroup(messages: readonly ViewMessage[], i: number): boolean {
  const prev = messages[i - 1];
  const cur = messages[i];
  if (!prev || !cur) return false;
  if (prev.sender !== cur.sender || prev.mine !== cur.mine) return false;
  if (cur.state !== 'sent' || prev.state !== 'sent') return false;
  return cur.ts - prev.ts <= GROUP_GAP_MS;
}

/** One letter for an avatar: the first letter of the name, upper-cased; "?" when there is none. */
export function avatarInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

export function statusTone(state: ChatStatus['state']): 'ok' | 'warn' | 'bad' | 'idle' {
  switch (state) {
    case 'online':
      return 'ok';
    case 'connecting':
    case 'syncing':
    case 'offline':
    case 'migrating':
      return 'warn';
    case 'migration_failed':
    case 'unavailable':
    case 'keystore_unavailable':
    case 'key_lost':
    case 'db_newer':
    case 'db_failed':
      return 'bad';
    case 'off':
      return 'idle';
  }
}

export function describeStatus(status: ChatStatus): string {
  switch (status.state) {
    case 'off':
      return 'Not signed in.';
    case 'offline':
      return 'Offline. Reconnecting…';
    case 'connecting':
      return 'Connecting…';
    case 'syncing':
      return `Catching up${status.node ? ` on ${status.node}` : ''}…`;
    case 'online':
      return `Online${status.node ? ` · ${status.node}` : ''}`;
    case 'unavailable':
      return 'Chat stopped after repeated failures. Try again, or sign out and in again.';
    case 'migrating':
      return migratingCopy(status.migration);
    case 'keystore_unavailable':
    case 'migration_failed':
    case 'key_lost':
    case 'db_newer':
    case 'db_failed':
      return chatStateCopy(status.state);
  }
}

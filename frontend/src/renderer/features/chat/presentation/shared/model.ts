import type { ChatStatus } from '@renderer/features/chat/ports/desktop-chat';
import type { ViewMessage } from '@renderer/features/chat/application/history/history-model';
import type { ThreadMessage } from '../thread/messages/thread-message';
import { chatStateCopy } from './ui-copy';

export function identityOf(status: ChatStatus): string | null {
  return status.user;
}

// A pending row has only its clientMsgId and keeps it after the ACK, so keying by it first keeps the row (and its
// <img>/<video>) mounted from pending to sent. Others' rows have only a seq. The prefixes keep a numeric
// clientMsgId from ever meeting a seq of the same digits. A bubble drawn at Send has neither until the chat process
// answers; it takes the clientMsgId then, so it is the same row when the database copy replaces it.
export function rowKey(m: Pick<ViewMessage, 'seq' | 'clientMsgId' | 'localKey'>): string {
  if (m.clientMsgId !== null) return `c:${m.clientMsgId}`;
  return m.localKey !== undefined ? `l:${m.localKey}` : `s:${m.seq}`;
}

// Within this gap, consecutive messages from one sender read as one block: no repeated avatar or name.
export const GROUP_GAP_MS = 5 * 60_000;

/** Whether message i only continues the previous one (same sender, sent state, a few minutes apart). */
export function continuesGroup(messages: readonly Pick<ThreadMessage, 'sender' | 'mine' | 'state' | 'ts'>[], i: number): boolean {
  const prev = messages[i - 1];
  const cur = messages[i];
  if (!prev || !cur) return false;
  if (prev.sender !== cur.sender || prev.mine !== cur.mine) return false;
  if (cur.state !== 'sent' || prev.state !== 'sent') return false;
  return cur.ts - prev.ts <= GROUP_GAP_MS;
}

/** Which of the six sender colours a name takes: a stable hash, so the same person is the same colour everywhere. */
export function hueOf(key: string | number): number {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return h % 6;
}

/**
 * A date formatter per option set, built once: `toLocaleTimeString(locales, options)` builds a new Intl formatter on
 * every call, which made drawing a page of 200 messages one long main-thread task.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();
export function formatDate(ts: number, options: Intl.DateTimeFormatOptions): string {
  const key = JSON.stringify(options);
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat([], options);
    formatters.set(key, f);
  }
  return f.format(ts);
}

/** A message's clock time, as the bubble shows it. */
export const clockTime = (ts: number): string => formatDate(ts, { hour: '2-digit', minute: '2-digit' });

/** The time a conversation row shows: the clock for today, "Yesterday", the weekday for this week, else the date. */
export function listTime(ts: number | null, now: number = Date.now()): string {
  if (ts === null) return '';
  const day = (t: number) => new Date(new Date(t).setHours(0, 0, 0, 0)).getTime();
  const days = Math.round((day(now) - day(ts)) / 86_400_000);
  if (days <= 0) return clockTime(ts);
  if (days === 1) return 'Yesterday';
  if (days < 7) return formatDate(ts, { weekday: 'short' });
  return formatDate(ts, { month: 'short', day: 'numeric' });
}

/** A count on a chip or a list: the number, or "99+" above 99. */
export const capCount = (n: number): string => (n > 99 ? '99+' : String(n));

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
      return 'warn';
    case 'unavailable':
    case 'storage_full':
    case 'sync_failed':
    case 'keystore_unavailable':
    case 'key_lost':
    case 'db_newer':
    case 'db_failed':
      return 'bad';
    case 'off':
    case 'signedOut':
      return 'idle';
  }
}

export function describeStatus(status: ChatStatus): string {
  switch (status.state) {
    case 'off':
    case 'signedOut':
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
    case 'storage_full':
      return 'Storage full. New messages cannot be saved until there is room on this device.';
    case 'sync_failed':
      return 'Chat could not catch up with the server. Sign out and in again.';
    case 'keystore_unavailable':
    case 'key_lost':
    case 'db_newer':
    case 'db_failed':
      return chatStateCopy(status.state);
  }
}

import type { ChatStatus } from '@shared/ipc/channels/chat';
import type { ViewMessage } from '@renderer/features/chat/application/history-model';
import { chatStateCopy } from './ui-copy';

export function identityOf(status: ChatStatus): string | null {
  return status.user && status.server ? `${status.user}@${status.server}` : null;
}

// A pending row has only its clientMsgId and keeps it after the ACK, so keying by it first keeps the row (and its
// <img>/<video>) mounted from pending to sent. Others' rows have only a seq. The prefixes keep a numeric
// clientMsgId from ever meeting a seq of the same digits.
export function rowKey(m: Pick<ViewMessage, 'seq' | 'clientMsgId'>): string {
  return m.clientMsgId !== null ? `c:${m.clientMsgId}` : `s:${m.seq}`;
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
      return 'warn';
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
    case 'keystore_unavailable':
    case 'key_lost':
    case 'db_newer':
    case 'db_failed':
      return chatStateCopy(status.state);
  }
}

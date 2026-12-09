// Test harness only: watches the conversation list the page draws and says when a chat's "X reacted to your message" line changes.
//
//   chat_list.update {conv_id, reason, has_react_line, ms_since_signal?}
//
// The line shows when the newest reaction on a message of mine is newer than the chat's last message (the rail's `reactIsNewer`). It
// changes when a reaction arrives (`react`, also a reaction that went away), when a newer message hides it (`message`), or when the list
// first loads with one already there (`load`). `ms_since_signal` is the time from the SIGNAL that caused a `react` change reaching this device
// to the list holding it, and is there only when that SIGNAL is known: a closed chat's one background catch-up is the case it exists for.
// An event names the chat and whether the line is there, never who reacted, with what, or any text. Nothing changed: nothing is emitted.

/** The part of a list row the line depends on. */
export interface ListRow {
  convId: number;
  lastTs: number | null;
  lastReact?: { at: number; by: string; emoji: string };
}

export type ChatListReason = 'react' | 'message' | 'load';

export interface ChatListUpdate {
  conv_id: number;
  reason: ChatListReason;
  has_react_line: boolean;
  ms_since_signal?: number;
}

/** What the row says: the line's identity (who, what, when) while it shows, else null. Compared, never emitted. */
const lineOf = (r: ListRow): string | null =>
  r.lastReact !== undefined && r.lastReact.at > (r.lastTs ?? 0) ? `${r.lastReact.by}\0${r.lastReact.emoji}\0${r.lastReact.at}` : null;

export interface ChatListWatch {
  /** The list as drawn now (null while it has not loaded: ignored). Emits one update per chat whose line changed since the last call. */
  update(rows: readonly ListRow[] | null): void;
}

export function createChatListWatch(emit: (u: ChatListUpdate) => void, signalAt: (conv: number) => number | undefined, now: () => number = Date.now): ChatListWatch {
  let seen: Map<number, { line: string | null; lastTs: number | null }> | null = null;
  return {
    update(rows) {
      if (rows === null) return;
      const first = seen === null;
      const next = new Map<number, { line: string | null; lastTs: number | null }>();
      for (const r of rows) {
        const line = lineOf(r);
        const was = seen?.get(r.convId);
        next.set(r.convId, { line, lastTs: r.lastTs });
        // A chat the watch has not seen: it matters only when it comes with a line (the first load, or a chat that appeared with one).
        if (was === undefined ? line === null : was.line === line) continue;
        const reason: ChatListReason = first ? 'load'
          : line === null && was !== undefined && (r.lastTs ?? 0) > (was.lastTs ?? 0) ? 'message' : 'react';
        const at = reason === 'react' ? signalAt(r.convId) : undefined;
        emit({ conv_id: r.convId, reason, has_react_line: line !== null, ...(at !== undefined && { ms_since_signal: Math.max(0, now() - at) }) });
      }
      seen = next;
    },
  };
}

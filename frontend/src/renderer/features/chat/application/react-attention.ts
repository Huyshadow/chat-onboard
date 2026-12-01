// The Page's side of the receiver state machine (spec 6.6, C2–C6): what the chat process says about the reactions of my messages
// (`state` events: unread or not, after the store's diff, G13) becomes a badge-free decision here: notify (C3), seen (C4), play
// once (C5), read (C6). The Page alone knows whether the window is active and whether a pill is on screen.
//
//   C2 UNREAD ── notifications allowed, at most once per message per hour ──▶ C3 NOTIFIED
//   C2/C3 ── pill in view, window active · chat opened · notification tapped ──▶ C4 SEEN ──▶ C5 PLAYED ──▶ C6 READ (REACT_READ once)
//   C2 ── Mark all read / read on another device (state: unread false) ──▶ C6, no animation
//   C2–C5 ── more taps ──▶ same state (the count changes only; 10 taps → one animation, one read)
//   C6 ── a new reaction (state: unread, higher rev) ──▶ C2

/** A notification for one message is shown at most once per hour (the read UI, and with it this module, goes in a later PR). */
const NOTIFY_MS = 3_600_000;

// It keeps `lastNotified` in memory only (R9, the diagram marks C3 optional): after a restart one extra notification per message is possible.

export interface UnreadReaction {
  convId: number;
  serverId: number;
  /** The rev of the newest reaction: a READ for it covers every older one. */
  rev: number;
  /** The newest reaction by someone else, for the notification. */
  reactKey?: string | undefined;
  from?: string | undefined;
}

export interface ReactAttentionDeps {
  now(): number;
  /** C3: shows a notification when the platform allows it; false when not allowed (the message then stays C2). */
  notify(n: UnreadReaction): boolean;
  /** C6: my READ, one per message (`items` absent: every unread message of the chat, Mark all read). */
  sendRead(convId: number, items?: { serverId: number; rev: number }[]): void;
  /** The window is visible and focused: C4 needs it ("pill on screen, window active"). */
  windowActive(): boolean;
  /** C5: the play happened (or was refused): the device remembers it through `rev`, so a restart never plays it again. */
  markPlayed?(convId: number, serverId: number, rev: number): void;
  /** C6 without an animation (read elsewhere, Mark all read, reaction removed): drop the play the Page was holding. */
  dropPlay?(convId: number, serverId: number): void;
  /** A notification was tapped: show that chat. */
  openChat?(convId: number, serverId: number): void;
  /** A message's unread state changed (the pill and the list redraw). */
  changed?(convId: number): void;
}

export interface ReactAttention {
  /** What the chat process said about my message (after its commit). */
  state(ev: { convId: number; serverId: number; unread: boolean; rev: number; reactKey?: string | undefined; from?: string | undefined }): void;
  /** The pill is on screen (C2/C3 → C4). Inactive window: it stays C2 until `activate` / `openChat`. True when it was read now. */
  seen(convId: number, serverId: number): boolean;
  /** The chat is open and shown: pills that were in view while the window was inactive count now (C2/C3 → C4). */
  openChat(convId: number): void;
  /** The chat is not shown any more. */
  leaveChat(convId: number): void;
  /** The window became active again. */
  activate(): void;
  /** C3 → C4: the person tapped the notification: the chat opens on that message. */
  tapNotification(convId: number, serverId: number): void;
  /** C2 → C6 for every unread message of the chat: READ, no animation. */
  markAllRead(convId: number): void;
  /** The rev of the unread reaction of a message (C2/C3), or null: what the pill reports once it is seen. */
  unreadRev(convId: number, serverId: number): number | null;
  /** How many messages of the chat have a reaction not read yet. */
  count(convId: number): number;
  /** Signed out / another account: forget everything. */
  clear(): void;
}

const keyOf = (convId: number, serverId: number) => `${convId}:${serverId}`;

export function createReactAttention(deps: ReactAttentionDeps): ReactAttention {
  const unread = new Map<string, UnreadReaction>();
  const lastNotified = new Map<string, number>();
  // The rev a READ was already sent for: a READ goes out once (a retry is the Engine's, and never replays).
  const readSent = new Map<string, number>();
  // Pills that were in view while the window was inactive.
  const deferred = new Set<string>();
  const shown = new Set<number>();

  function read(u: UnreadReaction): boolean {
    const k = keyOf(u.convId, u.serverId);
    if ((readSent.get(k) ?? 0) >= u.rev) return false;
    readSent.set(k, u.rev);
    unread.delete(k);
    deferred.delete(k);
    // C4 → C5: the pill plays the newest tap once; the device remembers it. C5 → C6: READ, once.
    deps.markPlayed?.(u.convId, u.serverId, u.rev);
    deps.sendRead(u.convId, [{ serverId: u.serverId, rev: u.rev }]);
    deps.changed?.(u.convId);
    return true;
  }

  function notify(u: UnreadReaction): void {
    const k = keyOf(u.convId, u.serverId);
    const last = lastNotified.get(k);
    // At most one per message per hour (a 2nd within 59 minutes is none, one after 60 is allowed).
    if (last !== undefined && deps.now() - last < NOTIFY_MS) return;
    // The person is looking at this chat: its pill is about to be seen, a notification would only repeat it.
    if (deps.windowActive() && shown.has(u.convId)) return;
    if (deps.notify(u)) lastNotified.set(k, deps.now());
  }

  return {
    state(ev) {
      const k = keyOf(ev.convId, ev.serverId);
      if (!ev.unread) {
        // C6 (read here or on another device), REACTION REMOVED, OWN REACTION: nothing to read, no animation.
        const had = unread.delete(k);
        deferred.delete(k);
        if (had) {
          deps.dropPlay?.(ev.convId, ev.serverId);
          deps.changed?.(ev.convId);
        }
        return;
      }
      // A reaction at or below a rev already read is not new (a resend of the same state).
      if ((readSent.get(k) ?? 0) >= ev.rev) return;
      const u: UnreadReaction = { convId: ev.convId, serverId: ev.serverId, rev: ev.rev, reactKey: ev.reactKey ?? unread.get(k)?.reactKey, from: ev.from ?? unread.get(k)?.from };
      const wasUnread = unread.has(k);
      unread.set(k, u);
      if (!wasUnread) deps.changed?.(ev.convId);
      notify(u);
    },

    seen(convId, serverId) {
      const k = keyOf(convId, serverId);
      const u = unread.get(k);
      if (!u) return false;
      if (!deps.windowActive()) {
        deferred.add(k);
        return false;
      }
      return read(u);
    },

    openChat(convId) {
      shown.add(convId);
      if (!deps.windowActive()) return;
      for (const k of [...deferred]) {
        const u = unread.get(k);
        if (u?.convId === convId) read(u);
      }
    },

    leaveChat(convId) {
      shown.delete(convId);
    },

    activate() {
      if (!deps.windowActive()) return;
      for (const k of [...deferred]) {
        const u = unread.get(k);
        if (u && shown.has(u.convId)) read(u);
      }
    },

    tapNotification(convId, serverId) {
      deps.openChat?.(convId, serverId);
      shown.add(convId);
      const u = unread.get(keyOf(convId, serverId));
      if (u) read(u);
    },

    markAllRead(convId) {
      let any = false;
      for (const [k, u] of [...unread]) {
        if (u.convId !== convId) continue;
        any = true;
        unread.delete(k);
        deferred.delete(k);
        readSent.set(k, Math.max(readSent.get(k) ?? 0, u.rev));
        deps.dropPlay?.(u.convId, u.serverId);
      }
      // The Engine reads what the store holds as unread (also messages this window has not seen state for).
      deps.sendRead(convId);
      if (any) deps.changed?.(convId);
    },

    unreadRev: (convId, serverId) => unread.get(keyOf(convId, serverId))?.rev ?? null,

    count(convId) {
      let n = 0;
      for (const u of unread.values()) if (u.convId === convId) n += 1;
      return n;
    },

    clear() {
      unread.clear();
      lastNotified.clear();
      readSent.clear();
      deferred.clear();
      shown.clear();
    },
  };
}

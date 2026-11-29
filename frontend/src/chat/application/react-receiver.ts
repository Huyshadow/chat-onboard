// The receiver state machine on the message author's devices (spec §6.6, C0–C6; G13), as pure functions.
//
// A message's state is three revisions beside `reaction_rev`: `otherRev` (the rev of the newest reaction by someone else)
// and `seenRev` (the rev up to which I have read), with unread = `otherRev > seenRev`. The diff of the stored set with the
// new one, per reactor, is what moves them: nothing is parsed from the event itself (G13). Animation is not decided here
// (C4 / C5 are the Page's: only it knows that the pill is on screen and the window is active).

export interface ReactRow { userId: string; reactKey: string; count: number }

export interface MsgReactState {
  /** The message is mine. The C-states are the author's: a message of somebody else is never unread. */
  mine: boolean;
  reactionRev: number;
  /** I have read up to this rev (my own `REACT_READ`, or one from another of my devices). */
  seenRev: number;
  /** The rev of the newest reaction by somebody else (0: none yet). */
  otherRev: number;
  /** The newest rev whose animation played (§8.6). */
  playedRev: number;
}

/** `animate` is always false: a saved reaction never plays by itself, the Page plays it once it is seen (C4 → C5). */
export type ReceiverEffect = { unread: boolean; badgeDelta: -1 | 0 | 1; animate: false };

const unreadOf = (s: MsgReactState): boolean => s.mine && s.otherRev > s.seenRev;
const delta = (before: MsgReactState, after: MsgReactState): -1 | 0 | 1 => (Number(unreadOf(after)) - Number(unreadOf(before))) as -1 | 0 | 1;

/**
 * One saved react update for a message: the stored set (`before`) against the new one (`after`) at `rev`.
 * - Not my message: nothing is unread (only `reactionRev` moves).
 * - A reaction of mine (any of my devices) is OWN REACTION: the pill only, never unread, badge or animation.
 * - Someone else's new reaction or a higher count: `otherRev = rev`, unread. More taps while unread change the count only.
 * - Someone else's reaction gone and none of theirs left: nothing is left to see, the unread is gone (REACTION REMOVED, R7).
 *   While another member's reaction remains it stays unread: the stored rows carry no rev to say which one was unseen.
 * An update that is not newer than `reactionRev` changes nothing (the store skips it too).
 */
export function diffReactions(me: string, s: MsgReactState, before: ReactRow[], after: ReactRow[], rev: number):
  { next: MsgReactState; effect: ReceiverEffect; added: ReactRow[]; removed: string[] } {
  if (rev <= s.reactionRev) return { next: s, effect: { unread: unreadOf(s), badgeDelta: 0, animate: false }, added: [], removed: [] };
  const base: MsgReactState = { ...s, reactionRev: rev };
  if (!s.mine) return { next: base, effect: { unread: false, badgeDelta: 0, animate: false }, added: [], removed: [] };

  const was = new Map(before.filter((r) => r.userId !== me).map((r) => [`${r.userId}\u0000${r.reactKey}`, r.count]));
  const others = after.filter((r) => r.userId !== me && r.count >= 1);
  const added = others.filter((r) => r.count > (was.get(`${r.userId}\u0000${r.reactKey}`) ?? 0));
  const reactorsNow = new Set(others.map((r) => r.userId));
  const removed = [...new Set(before.filter((r) => r.userId !== me && !reactorsNow.has(r.userId)).map((r) => r.userId))];

  let next = base;
  if (added.length > 0) next = { ...base, otherRev: rev };
  else if (removed.length > 0 && others.length === 0) next = { ...base, seenRev: Math.max(base.seenRev, base.otherRev) };
  return { next, effect: { unread: unreadOf(next), badgeDelta: delta(s, next), animate: false }, added, removed };
}

/**
 * `react_read` from another of my devices (or my own READ saved locally): everything up to `rev` is read, no animation.
 * A rev that is not above `seenRev` changes nothing; a read of an older rev leaves a newer reaction unread.
 */
export function applyReactRead(s: MsgReactState, rev: number): { next: MsgReactState; badgeDelta: -1 | 0 } {
  if (rev <= s.seenRev) return { next: s, badgeDelta: 0 };
  const next = { ...s, seenRev: rev };
  return { next, badgeDelta: delta(s, next) as -1 | 0 };
}

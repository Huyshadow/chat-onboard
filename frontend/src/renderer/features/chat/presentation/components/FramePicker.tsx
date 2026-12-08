import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import { REACT_LONG_PRESS_MS, RECEIVE_PLAY_TTL_MS } from '@shared/limits';
import type { ChatViewReacts } from '@shared/domain/chat-view';
import { avatarInitial, capCount, hueOf } from '../utils/model';
import { usePillSeen } from '../hooks/use-pill-seen';
import { CustomReacts, FrameCatalogue, ReactIcon } from './ReactIcon';
import { ReactionLottie } from './ReactionLottie';
import { useReceiveBudget } from '../reactions/receive-budget';
import { playableAt, restMs, useScrollGate, useStartPacer } from '../reactions/receive-rules';
import { useReactionRenderer } from '../reactions/renderer-context';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';

/**
 * The six seeded reacts, drawn still (`idle.webp`, or the glyph when this build has no file): what the picker lists
 * until the device keeps a catalogue from the server. Nothing plays on arrival (spec step 8); the author sees one play when the pill is seen (spec 5.6).
 */
export const FRAME_REACTS = SEEDED_REACTS;

interface FrameReact { id: string; key: string; label: string; custom?: boolean }

const labelOf = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);

// The catalogue context lives with ReactIcon, which draws from it; re-exported for the hosts that provide it.
export { FrameCatalogue } from './ReactIcon';

/** "My reacts": my custom reacts that are not deleted, from the catalogue (the owner index on the device side). */
function useMyReacts(me: string | null): readonly FrameReact[] {
  const stored = useContext(FrameCatalogue);
  return useMemo(
    () => (me === null ? [] : (stored ?? []).filter((r) => r.ownerId === me && !r.deleted).map((r) => ({ id: r.id, key: r.key, label: r.name || r.key, custom: true }))),
    [stored, me],
  );
}

function useFrameReacts(): { list: readonly FrameReact[]; byId: ReadonlyMap<string, FrameReact> } {
  const stored = useContext(FrameCatalogue);
  return useMemo(() => {
    // "All" is the builtins (spec §6.5); my own custom reacts get their own tab, someone else's are drawn, never offered.
    const builtins = stored?.filter((r) => r.ownerId === null && !r.deleted) ?? [];
    const list = builtins.length ? builtins.map((r) => ({ id: r.id, key: r.key, label: labelOf(r.key) })) : FRAME_REACTS;
    return { list, byId: new Map(list.map((r) => [r.id, r])) };
  }, [stored]);
}

/** Per react key, the taps of everyone, most tapped first (ties by key): the order the chip and the dialog use. */
function totalsOf(reacts: ChatViewReacts): { key: string; count: number }[] {
  const totals = new Map<string, number>();
  for (const r of reacts.rows) totals.set(r.reactKey, (totals.get(r.reactKey) ?? 0) + r.count);
  return [...totals].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
}

const CHIP_ICONS = 3;
/** The user of the view's unnamed row: the taps of members the device cannot name (reactViewRows' remainder). */
const OTHERS = '';
/** CSS px of a react icon on the pill. */
const CHIP_ICON_PX = 16;

/**
 * A play my own tap asked for on the pill (spec §5.5): `small` plays Telegram Web's tap (`around` + `center`) on that key's icon, `big` a 112 px play
 * centred on the pill. A new `nonce` is a new play, even of the same key.
 */
export interface ReactFlash { reactKey: string; size: 'small' | 'big'; nonce: number }

/**
 * Receiver play (spec 5.6): once the pill is seen, the unplayed tap plays what its sender saw: Telegram Web's tap on
 * the key's icon for a click, the big play over the pill for a long press (`effect: 'big'`). It is marked played as
 * the play starts (also when the renderer refuses it), so a crash mid-play never plays it again. A revision is played
 * at most once per mount even before the view drops it. Its nonce is the negative revision, so it never meets one of
 * my own taps' nonces.
 *
 * Under a flood (receive-budget.ts): a pill plays one received tap at a time. A newer tap that lands mid-play is not cut in:
 * when the play ends, the newest one still unplayed plays once and the ones between never do, so the last tap seen is always
 * the latest. A play also needs a slot of the page's share; with none free it is dropped (marked played, the count shows it).
 * A tap that waited off screen longer than RECEIVE_PLAY_TTL_MS is dropped the same way when its pill is seen.
 * After a received play ends the pill rests before the next: under a flood every pull brings a newer tap, and without the rest
 * every pill would animate without a break. The rest follows the load when the play ends: 300 ms when the workers are calm, up
 * to REACTION_RECEIVE_COOLDOWN_MS (2 s) when they are busy or the page's share is nearly full (receive-rules.ts, step 18).
 * Scroll rules (receive-rules.ts): no play starts while the thread scrolls fast (9b), the pill must stay half seen a moment
 * first (9c), the pills that may play start one at a time, REACTION_START_STAGGER_MS apart (stagger), and a play whose pill
 * has left the screen stops (19).
 * REACTION_RECEIVE_PLAY=restart is the old behavior (a newer revision stops the play and starts at once); REACTION_RECEIVE_LIMIT=0 lifts the share;
 * REACTION_SCROLL_RULES=0 and REACTION_ADAPTIVE_REST=0 are the rules before 9b/9c/19 and the load-based rest.
 */
function useUnplayedPlay(pill: RefObject<Element | null>, drawn: boolean, reacts: ChatViewReacts, onSeen: ((rev: number) => void) | undefined) {
  const unplayed = onSeen ? (reacts.unplayed ?? null) : null;
  const budget = useReceiveBudget();
  const renderer = useReactionRenderer();
  const [play, setPlay] = useState<ReactFlash | null>(null);
  // Watched while a tap waits and while its play runs: the off-screen stop needs to know when the pill leaves.
  const view = usePillSeen(pill, drawn && (unplayed !== null || play !== null));
  const markedRev = useRef(0);
  const report = useRef(onSeen);
  report.current = onSeen;
  const slot = useRef<(() => void) | null>(null);
  const free = useCallback(() => {
    slot.current?.();
    slot.current = null;
  }, []);
  const rev = unplayed?.rev ?? 0;
  const reactKey = unplayed?.reactKey ?? null;
  const big = unplayed?.effect === 'big';
  const at = unplayed?.at;
  const config = ReactionRendererFactory.config();
  const { receivePlay, receiveCooldownMs, scrollRules, dwellMs, scrollSettleMs, offscreenStopMs, adaptiveRest } = config;
  const gate = useScrollGate(config.scrollSpeedLimitPxS);
  const pacer = useStartPacer(config.startStaggerMs);
  // The end of the last received play's rest; a timer clears it so the newest tap waiting then plays.
  const [restUntil, setRestUntil] = useState(0);
  useEffect(() => {
    if (restUntil === 0) return;
    const t = setTimeout(() => setRestUntil(0), Math.max(0, restUntil - Date.now()));
    return () => clearTimeout(t);
  }, [restUntil]);
  const waits = receivePlay === 'trailing' && (play !== null || restUntil !== 0);
  const { seen, seenSince } = view;
  useEffect(() => {
    if (!seen || reactKey === null || rev <= markedRev.current || waits) return;
    const start = () => {
      markedRev.current = rev;
      report.current?.(rev);
      const size = big ? 'big' : 'small';
      free();
      // Stale: it arrived long before anyone could see it; the count already shows it.
      const stale = at !== undefined && Date.now() - at > RECEIVE_PLAY_TTL_MS;
      slot.current = stale ? null : budget.take(size);
      setPlay(slot.current ? { reactKey, size, nonce: -rev } : null);
    };
    if (!scrollRules) {
      start();
      return;
    }
    if (seenSince === null) return;
    // 9b + 9c: the gate's last fast scroll is read when the wait ends, so a scroll costs nothing here; a newer one waits again.
    // Then the pill waits its turn in the page's pacer (stagger); a fast scroll that came meanwhile sends it back to waiting.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let giveUp: (() => void) | undefined;
    const waitMs = () => playableAt(seenSince, gate.lastFastAt(), dwellMs, scrollSettleMs) - Date.now();
    const check = () => {
      const wait = waitMs();
      if (wait > 0) {
        timer = setTimeout(check, wait);
        return;
      }
      giveUp = pacer.request(() => {
        giveUp = undefined;
        if (waitMs() > 0) {
          check();
          return false;
        }
        start();
        return slot.current !== null;
      });
    };
    check();
    return () => {
      clearTimeout(timer);
      giveUp?.();
    };
  }, [seen, seenSince, reactKey, rev, big, at, waits, budget, free, scrollRules, gate, pacer, dwellMs, scrollSettleMs]);
  useEffect(() => free, [free]);
  const done = useCallback(() => {
    free();
    setPlay(null);
    if (receivePlay !== 'trailing') return;
    // 18: the load is read after this play let go of its slot and its worker.
    const ms = adaptiveRest
      ? restMs({ busy: renderer.stats().busy ?? 0, budget: budget.load() },
        { minMs: config.receiveRestMinMs, maxMs: receiveCooldownMs, busyThreshold: config.restBusyThreshold, budgetThreshold: config.restBudgetThreshold })
      : receiveCooldownMs;
    if (ms > 0) setRestUntil(Date.now() + ms);
  }, [free, receivePlay, receiveCooldownMs, adaptiveRest, renderer, budget, config.receiveRestMinMs, config.restBusyThreshold, config.restBudgetThreshold]);
  // 19: fully off screen this long ends the play (its slot and worker time are freed); it was marked played, so it never replays.
  const { offSince } = view;
  const running = play !== null;
  useEffect(() => {
    if (!scrollRules || !running || offSince === null) return;
    const t = setTimeout(done, Math.max(0, offSince + offscreenStopMs - Date.now()));
    return () => clearTimeout(t);
  }, [scrollRules, running, offSince, offscreenStopMs, done]);
  return { play, done };
}

/**
 * The pill's count grew: a new number for its key, so the count's span mounts again and its CSS bump (thread.css, scale 1 → 1.15 → 1,
 * transform only) plays once. It never touches the renderer, the workers or the received share, so it also shows the taps that
 * arrive while the pill rests. Not on the first draw, and not when it shrinks; prefers-reduced-motion turns the bump off in CSS.
 */
function useCountBump(total: number): number {
  const { countBump } = ReactionRendererFactory.config();
  const [bump, setBump] = useState(0);
  const last = useRef(total);
  useEffect(() => {
    if (countBump && total > last.current) setBump((n) => n + 1);
    last.current = total;
  }, [total, countBump]);
  return bump;
}

/**
 * A message's reacts on its bubble: the most tapped icons and the sum of everyone's taps (every number on screen is
 * a sum of taps). It only shows: a click opens the reactions dialog, hovering shows nothing, and pressing an icon sends
 * nothing (a tap goes through the round react button or the bar). Pending while my taps are on their way. `flash` plays
 * once per nonce; if the pill is not drawn yet (my first tap is on its way), it plays when the pill appears.
 */
export function ReactChip({ reacts, viewer, flash, sender, onUnplayedSeen, onSpotlight, onEffectPlay, onClear }: {
  reacts: ChatViewReacts;
  viewer: string | null;
  /** My own tap's play on this pill: small on the tapped icon, or big over the bubble (long press). */
  flash?: ReactFlash | null;
  /** Who wrote the message: only its author's page plays an unplayed tap (spec 5.6). */
  sender?: string;
  /** The unplayed tap started playing (or could not): mark it played through `rev`. Without it nothing plays. */
  onUnplayedSeen?(rev: number): void;
  /** Another member's long press started its big play here: the row puts the message in the spotlight. */
  onSpotlight?(): void;
  /** A big play's effect layer started on its surface: `local` for my own long press, `signal` for another member's. Absent (not observing): nothing is reported. */
  onEffectPlay?(e: { reactKey: string; source: 'local' | 'signal' }): void;
  /** Removes one react of mine from the message; the dialog offers it on each of mine. Without it the dialog only shows. */
  onClear?(reactKey: string): void;
}) {
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const [ended, setEnded] = useState<number | null>(null);
  const [burstAt, setBurstAt] = useState<{ nonce: number; x: number; y: number } | null>(null);
  const authorsPill = viewer !== null && sender === viewer;
  // The pill's button exists only while something is counted: the seen-observer must wait for it, not attach to nothing.
  const hasTaps = reacts.rows.some((r) => r.count > 0);
  const playing = useUnplayedPlay(chip, hasTaps, reacts, authorsPill ? onUnplayedSeen : undefined);
  const spotlight = useRef(onSpotlight);
  spotlight.current = onSpotlight;
  const receivedBig = playing.play?.size === 'big' ? playing.play.nonce : null;
  useEffect(() => {
    if (receivedBig !== null) spotlight.current?.();
  }, [receivedBig]);
  const totals = totalsOf(reacts);
  const total = totals.reduce((n, t) => n + t.count, 0);
  const bump = useCountBump(total);
  // My own tap's play first; otherwise the receiver's play of another member's tap. My tap ends a received play on this pill
  // (it is never drawn, so its slot would be held and a newer received tap would wait on it).
  const mine = flash && flash.nonce !== ended ? flash : null;
  const shadowed = mine !== null && playing.play !== null;
  const endReceived = playing.done;
  useEffect(() => {
    if (shadowed) endReceived();
  }, [shadowed, endReceived]);
  const live = mine ?? playing.play;
  const bigNonce = live?.size === 'big' ? live.nonce : null;
  const drawn = total > 0;
  // A big play sits on the page's body (the thread's scroll box would clip it), centred where the pill is now.
  useLayoutEffect(() => {
    if (bigNonce === null || !chip.current) return;
    const r = chip.current.getBoundingClientRect();
    setBurstAt({ nonce: bigNonce, x: r.left + r.width / 2, y: r.top + r.height / 2 });
  }, [bigNonce, drawn]);
  if (total === 0 && !reacts.failed && !reacts.sending) return null;
  const end = (nonce: number) => () => (nonce < 0 ? playing.done() : setEnded(nonce));
  const words = totals.map((t) => `${labelOf(t.key)} ${t.count}`).join(', ');
  return (
    <span className="chat-frame" data-testid="message-reacts"
      data-status={reacts.pending ? 'pending' : reacts.sending ? 'sending' : reacts.failed ? 'failed' : 'confirmed'}>
      {total > 0 && (
        <button ref={chip} type="button" className="chat-react-chip" aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Reactions: ${words}${reacts.pending ? ', sending' : ''}`} onClick={() => setOpen(true)}>
          {totals.slice(0, CHIP_ICONS).map((t) => live?.size === 'small' && live.reactKey === t.key
            ? <ReactionLottie key={`${t.key}:${live.nonce}`} reactKey={t.key} size={CHIP_ICON_PX} clip="tap" onDone={end(live.nonce)} />
            : <ReactIcon key={t.key} reactKey={t.key} size={CHIP_ICON_PX} />)}
          <span key={bump} className={bump > 0 ? 'chat-react-total chat-react-bump' : 'chat-react-total'} data-testid="react-total">{capCount(total)}</span>
        </button>
      )}
      {reacts.failed && <small className="chat-meta chat-failed"> Not saved</small>}
      {/* A8: a tap kept from before a restart is being resent; it is not in the database yet and is not counted. It has no
          visible label (the chip shows only what is saved): data-status="sending" on the frame above is the only sign of it. */}
      {open && <ReactionsDialog reacts={reacts} viewer={viewer} onClear={onClear} onClose={() => { setOpen(false); chip.current?.focus(); }} />}
      {live?.size === 'big' && burstAt?.nonce === live.nonce && createPortal(
        <span className="chat-react-burst" data-testid="reaction-burst" aria-hidden="true" style={{ left: `${burstAt.x}px`, top: `${burstAt.y}px` }}>
          <ReactionLottie key={live.nonce} reactKey={live.reactKey} size={CHIP_ICON_PX} clip="big" onDone={end(live.nonce)}
            onEffect={onEffectPlay && (() => onEffectPlay({ reactKey: live.reactKey, source: live.nonce < 0 ? 'signal' : 'local' }))} />
        </span>,
        document.body,
      )}
    </span>
  );
}

/**
 * Who reacted, in Zalo PC's "Biểu cảm" modal: tabs along the top ("All" and one per react, each with its taps, the active
 * one underlined in blue) and the people below, each with an avatar, a name and, on the right, each react they used with
 * ×taps, in the message's order (the tabs' order, so a tie never reshuffles a row). My row comes first, on a tinted card.
 * Names only (I am "You"): the view keeps no time per tap, so no time-ago line. On someone else's message the device knows
 * only the totals and mine, so the taps of everyone else are one "Others" row, drawn last. With `onClear`, each react of
 * mine has its own ✕ that removes that react only. Reads what the device keeps, so it works offline. Closes on ✕, Escape or a press outside it.
 */
export function ReactionsDialog({ reacts, viewer, onClear, onClose }: { reacts: ChatViewReacts; viewer: string | null; onClear?(reactKey: string): void; onClose(): void }) {
  const [picked, setTab] = useState<string | null>(null);
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const totals = totalsOf(reacts);
  // A tab whose react is gone (I cleared the last of it) falls back to All.
  const tab = picked !== null && totals.some((t) => t.key === picked) ? picked : null;
  const rank = new Map(totals.map((t, i) => [t.key, i]));
  const all = totals.reduce((n, t) => n + t.count, 0);
  const users = new Map<string, { key: string; count: number }[]>();
  for (const r of reacts.rows) {
    if (r.count < 1 || (tab !== null && r.reactKey !== tab)) continue;
    const list = users.get(r.userId) ?? [];
    list.push({ key: r.reactKey, count: r.count });
    users.set(r.userId, list);
  }
  const sum = (list: { count: number }[]) => list.reduce((n, x) => n + x.count, 0);
  // Me first, then people by their taps, and the unnamed rest last.
  const place = (userId: string) => (userId === viewer ? 0 : userId === OTHERS ? 2 : 1);
  const rows = [...users].sort((a, b) => place(a[0]) - place(b[0]) || sum(b[1]) - sum(a[1]) || (a[0] < b[0] ? -1 : 1));
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onClose();
  };
  // On the page's body: inside the bubble, a fixed scrim would be clipped by the thread's scroll box.
  return createPortal(
    <div className="chat-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="chat-dialog chat-reactions-dialog"
        data-testid="reactions-dialog" onKeyDown={onKeyDown}>
        <header className="chat-dialog-head">
          <h2 id={titleId}>Reactions</h2>
          <button type="button" className="btn-ghost chat-hit chat-dialog-close" aria-label="Close" onClick={onClose}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <div className="chat-reactions-body">
          <div role="tablist" className="chat-reactions-tabs">
            <button type="button" role="tab" aria-selected={tab === null} onClick={() => setTab(null)}>
              <span>All</span> <span className="chat-reactions-count">{all}</span>
            </button>
            {totals.map((t) => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} aria-label={`${labelOf(t.key)} ${t.count}`} onClick={() => setTab(t.key)}>
                <ReactIcon reactKey={t.key} size={16} className="chat-reactions-glyph" /> <span className="chat-reactions-count">{t.count}</span>
              </button>
            ))}
          </div>
          <ul className="chat-reactions-rows" role="tabpanel">
            {rows.map(([userId, list]) => {
              const me = userId === viewer;
              const others = userId === OTHERS;
              const name = me ? 'You' : others ? 'Others' : userId;
              const taps = sum(list);
              const clearable = me && onClear !== undefined;
              return (
                <li key={userId} data-testid="reaction-row" data-hue={hueOf(userId)} data-me={me || undefined} data-others={others || undefined}>
                  <span className="chat-avatar" aria-hidden="true">
                    {others
                      ? <svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><circle cx="7.5" cy="7" r="3" /><circle cx="13.5" cy="7.5" r="2.4" /><path d="M2 16c0-3 2.5-5 5.5-5S13 13 13 16z" /><path d="M12.4 11.3c.4-.1.8-.1 1.1-.1 2.6 0 4.5 1.8 4.5 4.8h-3.6c0-1.9-.7-3.5-2-4.7z" /></svg>
                      : avatarInitial(userId)}
                  </span>
                  <span className="chat-reactions-who">
                    <span className="chat-reactions-id">
                      <span className="chat-reactions-name">{name}</span>
                      <span className="chat-reactions-sub">{clearable ? 'Press ✕ to remove one' : `${taps} ${taps === 1 ? 'reaction' : 'reactions'}`}</span>
                    </span>
                    <span className="chat-reactions-taps">
                      {list.sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0)).map((x) => (
                        <span key={x.key} aria-label={`${labelOf(x.key)} ${x.count}`} data-mine={clearable || undefined}>
                          <ReactIcon reactKey={x.key} size={16} /><span className="chat-reactions-times">×{capCount(x.count)}</span>
                          {clearable && (
                            <button type="button" className="chat-reactions-clear" aria-label={`Remove my ${labelOf(x.key)}`} title={`Remove my ${labelOf(x.key)}`} onClick={() => onClear(x.key)}>
                              <svg aria-hidden="true" viewBox="0 0 12 12" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                                <path d="M3 3l6 6M9 3 3 9" />
                              </svg>
                            </button>
                          )}
                        </span>
                      ))}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>,
    document.body,
  );
}

interface ReactPickerProps {
  disabled: boolean;
  /** Whether I have reacts on the message (shown or pending): offers "Remove my reactions". */
  mine: boolean;
  /** My most tapped react on the message: the like button shows it, as Zalo PC does. */
  myKey?: string;
  /** One tap; `big` for a long press, which the message author's pill plays big too. */
  onTap(reactKey: string, effect?: 'big'): void;
  onClear(): void;
  /** A tap was sent from the picker: `small` for a click, `big` for a long press. The row plays it on the pill. */
  onPlayed?(reactKey: string, size: 'small' | 'big'): void;
  /**
   * A1: the bubble asked for the bar (hover, right-click or double-click on it). A new number opens it; 0 is "never asked".
   * Opening plays each choice's hover clip once and sends nothing (A0 → A1).
   */
  openSignal?: number;
}

/** Holding a choice this long sends one tap with the big play (spec §5.5, A3). */
const LONG_PRESS_MS = REACT_LONG_PRESS_MS;
/** How long the bar plays out after a long press before it closes; matches `chat-frame-out` in thread.css. */
const CLOSE_MS = 220;
/** Room a react's name needs above the bar (thread.css: the label sits 34 px above its react). */
const TIP_ROOM = 34;

/**
 * Opens on a sent message. Each pick is one tap (+1 of that react for me) and shows at once; the picker stays open
 * so taps can follow each other (the lane sums them). Hovering the bubble, a right-click or a double-click on it opens it too. Each time it opens, every choice plays its hover clip once. Hovering or focusing a choice loops its hover play on this
 * device only; nothing is sent until it is picked. A click sends a tap with a small play on the pill; a held
 * choice grows, and at 400 ms it sends one tap and the big play shows over the pill while the choice keeps growing
 * and the bar fades out.
 * Leaving the choice (or a cancelled press) before then sends nothing. A press anywhere outside it, or Escape, closes it.
 */
/** Fired on `document` with the opener's id when a picker opens; every other open picker closes. */
const PICKER_OPENED = 'chat-frame-picker-opened';
/** True while a full panel is open: hovering another message then leaves it be (the way to it can cross the next bubble), and a press outside closes it. */
let widePanelOpen = false;

export function FramePicker({ disabled, mine, myKey, onTap, onClear, onPlayed, openSignal = 0 }: ReactPickerProps) {
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  // The choice being held: it grows until the long press fires.
  const [holding, setHolding] = useState<string | null>(null);
  // The long-pressed choice while the bar plays out: it keeps growing and fades, the rest of the bar fades, then closes.
  const [launch, setLaunch] = useState<string | null>(null);
  // Each time the bar opens, every choice plays its hover clip once; a choice leaves this set when its play ends or
  // the pointer takes it over.
  const [intro, setIntro] = useState<ReadonlySet<string>>(() => new Set());
  const { list: builtins } = useFrameReacts();
  const custom = useContext(CustomReacts);
  const mineList = useMyReacts(custom?.me ?? null);
  const [tab, setTab] = useState<'all' | 'mine'>('all');
  // The bar (six reacts and a chevron) is the way in; the chevron opens the full panel (header, grid, tabs). My reacts only exist there.
  const [expanded, setExpanded] = useState(false);
  // "Manage…": the Replace and Delete badges stay on every tile instead of showing on hover alone.
  const [manage, setManage] = useState(false);
  const wide = !!custom && (expanded || tab === 'mine');
  const list = tab === 'mine' ? mineList : builtins;
  const endIntro = (id: string) => setIntro((s) => {
    if (!s.has(id)) return s;
    const next = new Set(s);
    next.delete(id);
    return next;
  });
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPress = () => {
    if (press.current !== null) clearTimeout(press.current);
    press.current = null;
    setHolding(null);
  };
  const cancelClosing = () => {
    if (closing.current !== null) clearTimeout(closing.current);
    closing.current = null;
    setLaunch(null);
  };
  useEffect(() => () => { cancelPress(); cancelClosing(); }, []);
  // A0 → A1 from the bubble: open (once per request), play each choice's hover clip once; nothing is sent.
  const asked = useRef(openSignal);
  useEffect(() => {
    if (openSignal === asked.current) return;
    asked.current = openSignal;
    if (disabled || open || widePanelOpen) return;
    cancelClosing();
    setIntro(new Set(list.map((r) => r.id)));
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSignal]);
  // Each opening starts from the bar.
  useEffect(() => {
    if (open) return;
    setExpanded(false);
    setManage(false);
  }, [open]);
  // One bar at a time (Zalo): opening this picker closes any other message's.
  const me = useId();
  useEffect(() => {
    if (!open) return;
    document.dispatchEvent(new CustomEvent(PICKER_OPENED, { detail: me }));
    const other = (e: Event) => { if ((e as CustomEvent<string>).detail !== me) setOpen(false); };
    document.addEventListener(PICKER_OPENED, other);
    return () => document.removeEventListener(PICKER_OPENED, other);
  }, [open, me]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  // Zalo PC: a small round ✕ at the end of the bar, named by its tooltip. In the panel it moves to the header line as a
  // labelled button: a bare ✕ there reads as Close, but this removes my reactions.
  const clearButton = mine && (
    <button type="button" role="menuitem" className="chat-react-clear" aria-label="Remove my reactions" title="Remove my reactions"
      onClick={() => {
        setOpen(false);
        onClear();
      }}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
      {wide && 'Remove my reactions'}
    </button>
  );
  useEffect(() => {
    if (!open || !wide) return;
    widePanelOpen = true;
    return () => { widePanelOpen = false; };
  }, [open, wide]);
  // The full panel opens upward, where the bar was, so the pointer that pressed the chevron is already on it (below, reaching it would
  // cross the next message, whose hover opens its own bar and closes this one). With less room above than the panel is tall, and more
  // below, it opens downward instead; the thread's scroll box clips it at the composer, so room below counts only up to there.
  // The bar's react names show above each react; on the top message the scroll box clips them there, so they show below (tipBelow).
  const menu = useRef<HTMLSpanElement>(null);
  const [flip, setFlip] = useState(false);
  const [tipBelow, setTipBelow] = useState(false);
  useLayoutEffect(() => {
    const panel = menu.current;
    const bubble = panel?.offsetParent;
    if (!open || !panel || !(bubble instanceof HTMLElement)) { setFlip(false); setTipBelow(false); return; }
    let box: HTMLElement | null = panel.parentElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    if (!box) return;
    const room = box.getBoundingClientRect();
    if (!wide) {
      setFlip(false);
      setTipBelow(panel.getBoundingClientRect().top - room.top < TIP_ROOM);
      return;
    }
    const at = bubble.getBoundingClientRect();
    const above = at.top + 8 - room.top;
    const below = room.bottom - (at.bottom + 22);
    setFlip(above < panel.offsetHeight && below > above);
  }, [open, wide]);
  return (
    // Zalo PC: a small round react button just outside the bubble's bottom corner, shown while the message is hovered or focused.
    <span ref={root} className="chat-frame-picker" data-open={open || undefined}>
      <button ref={trigger} type="button" className="chat-frame-trigger" aria-label="React to message" aria-haspopup="menu" aria-expanded={open}
        disabled={disabled} onClick={() => {
          // Set with the opening itself (not in an effect after it): one render opens the bar and starts the plays.
          cancelClosing();
          if (!open) setIntro(new Set(list.map((r) => r.id)));
          setOpen(!open);
        }}>
        {myKey ? <ReactIcon reactKey={myKey} size={18} /> : <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 14C3 10.5 2 7 3.5 5 5 3.2 7.2 3.5 8 5.2 8.8 3.5 11 3.2 12.5 5 14 7 13 10.5 8 14z" />
        </svg>}
      </button>
      {open && (
        <span ref={menu} role="menu" aria-label="Pick a reaction" className="chat-frame-menu" data-reaction-row="" data-flip={flip || undefined} data-tip-below={(!wide && tipBelow) || undefined} data-closing={launch !== null || undefined} data-custom-tab={custom ? tab : undefined}
          data-wide={wide || undefined} data-manage={(wide && manage) || undefined}>
          {wide && (
            <span className="chat-frame-head">
              <b>{tab === 'mine' ? 'MY REACTS' : 'REACTS'}</b>
              <span className="chat-frame-head-actions">
                {clearButton}
                {tab === 'mine' && custom?.onDelete && (
                  <button type="button" className="chat-frame-manage" aria-pressed={manage} onClick={() => setManage((m) => !m)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">{manage ? <path d="M3 8.5l3.2 3.2L13 4.8" /> : <path d="M2.5 13.5l.7-3L10.8 3a1.4 1.4 0 0 1 2 0l.2.2a1.4 1.4 0 0 1 0 2L5.5 12.8z" />}</svg>
                    Manage
                  </button>
                )}
              </span>
            </span>
          )}
          {list.map((r) => (
            <span key={r.id} className="chat-frame-cell" data-label={r.label}>
              <button type="button" role="menuitem" aria-label={r.label}
                data-playing={playing === r.id || undefined}
                data-holding={holding === r.id || undefined}
                data-launch={launch === r.id || undefined}
                data-mine={r.key === myKey || undefined}
                onPointerEnter={() => { endIntro(r.id); setPlaying(r.id); }}
                onPointerLeave={() => { cancelPress(); setPlaying(null); }}
                onFocus={() => { endIntro(r.id); setPlaying(r.id); }} onBlur={() => setPlaying(null)}
                onPointerDown={() => {
                  cancelPress();
                  setHolding(r.id);
                  press.current = setTimeout(() => {
                    press.current = null;
                    setHolding(null);
                    setPlaying(null);
                    onTap(r.key, 'big');
                    onPlayed?.(r.key, 'big');
                    // The bar gives way to the big play: the choice keeps growing as the bar fades (it takes no pointer
                    // meanwhile, so the release's click lands on no choice), then it closes.
                    setLaunch(r.id);
                    closing.current = setTimeout(() => {
                      closing.current = null;
                      setLaunch(null);
                      setOpen(false);
                      trigger.current?.focus({ preventScroll: true });
                    }, CLOSE_MS);
                  }, LONG_PRESS_MS);
                }}
                onPointerUp={cancelPress} onPointerCancel={cancelPress}
                onClick={() => {
                  cancelPress();
                  onTap(r.key);
                  onPlayed?.(r.key, 'small');
                }}>
                {r.custom
                  ? <ReactIcon reactKey={r.key} size={32} />
                  : <ReactionLottie reactKey={r.key} size={32} clip={playing === r.id || intro.has(r.id) ? 'hover' : null}
                    onDone={playing === r.id ? undefined : () => endIntro(r.id)} />}
              </button>
              {tab === 'mine' && custom?.onDelete && (
                // Small round badges on the tile's top corners: Replace on the left, Delete on the right.
                <span className="chat-react-item-actions">
                  <button type="button" aria-label={`Replace ${r.label}`} title="Replace" onClick={() => { setOpen(false); custom.onAdd(r.key); }}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 14l1-4 8-8 3 3-8 8z" /></svg>
                  </button>
                  <button type="button" aria-label={`Delete ${r.label}`} title="Delete" onClick={() => custom.onDelete?.(r.key)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" /></svg>
                  </button>
                </span>
              )}
            </span>
          ))}
          {custom && tab === 'mine' && (
            <button type="button" role="menuitem" className="chat-react-add" aria-label="Add custom react" title="Add custom react"
              onClick={() => {
                setOpen(false);
                custom.onAdd();
              }}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12" /></svg>
            </button>
          )}
          {tab === 'mine' && !!custom?.uploads?.length && (
            <span className="chat-react-upload-status" role="status">
              {custom.uploads.map((upload) => (
                <span key={upload.uploadId} data-status={upload.status}>
                  <span>
                    {upload.name} · {upload.status === 'uploading' ? 'Uploading' : upload.status === 'processing' ? 'Processing' : (
                      upload.error === 'too_big' ? 'Larger than 10 MB' : upload.error === 'bad_format' ? 'Unsupported file format' : 'Upload rejected'
                    )}
                  </span>
                  {upload.status !== 'rejected' && <i className="chat-react-upload-bar" aria-hidden="true" />}
                  {upload.status === 'rejected' && custom.onDismiss && (
                    <button type="button" aria-label={`Dismiss ${upload.name}`} onClick={() => custom.onDismiss?.(upload.uploadId)}>Dismiss</button>
                  )}
                </span>
              ))}
            </span>
          )}
          {tab === 'mine' && <small className="chat-react-hint">SVG or Lottie JSON, up to 10 MB</small>}
          {!wide && clearButton}
          {custom && (
            // The bar's chevron opens the panel; in the panel it sits in the tab row (All, My reacts) and folds it back.
            <span className="chat-frame-foot">
              {wide && (
                <span role="tablist" aria-label="Reaction sets" className="chat-frame-tabs">
                  <button type="button" role="tab" aria-selected={tab === 'all'} onClick={() => setTab('all')}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1.5" /><rect x="9" y="2" width="5" height="5" rx="1.5" /><rect x="2" y="9" width="5" height="5" rx="1.5" /><rect x="9" y="9" width="5" height="5" rx="1.5" /></svg>
                    All
                  </button>
                  <button type="button" role="tab" aria-selected={tab === 'mine'} onClick={() => setTab('mine')}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.5" r="3" /><path d="M2.5 14c.5-3 2.8-4.5 5.5-4.5s5 1.5 5.5 4.5z" /></svg>
                    My reacts
                  </button>
                </span>
              )}
              <button type="button" className="chat-frame-more" aria-label={wide ? 'Fewer reacts' : 'More reacts'} aria-expanded={wide}
                onClick={() => { if (wide) setTab('all'); setExpanded(!wide); setManage(false); }}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d={wide ? 'M3 10l5-5 5 5' : 'M3 6l5 5 5-5'} /></svg>
              </button>
            </span>
          )}
        </span>
      )}
    </span>
  );
}

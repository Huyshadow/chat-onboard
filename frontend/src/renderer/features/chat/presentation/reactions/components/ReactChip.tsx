import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { RECEIVE_PLAY_MAX_MS, RECEIVE_PLAY_TTL_MS } from '@shared/limits';
import type { ChatViewReacts } from '@shared/domain/chat-view';
import { capCount } from '@renderer/features/chat/presentation/shared/model';
import { usePillSeen } from '../usePillSeen';
import { ReactIcon } from './ReactIcon';
import { ReactionLottie } from './ReactionLottie';
import { ReactionsDialog } from './ReactionsDialog';
import { labelOf, totalsOf } from './react-totals';
import type { LatestTap, PlaySize } from '@renderer/lib/reaction-anim/core/receive-budget';
import { useReceiveBudget } from '../receive-budget';
import { playableAt, restMs, useScrollGate, useStartPacer } from '../receive-rules';
import { useReactionConfig, useReactionRenderer } from '../renderer-context';

const CHIP_ICONS = 3;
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
 * Under a flood (lib/reaction-anim/core/receive-budget.ts): a pill plays one received tap at a time. A newer tap that lands mid-play is not cut in:
 * when the play ends, the newest one still unplayed plays once and the ones between never do, so the last tap seen is always
 * the latest. A play also needs a slot of the page's share; with none free it is dropped (marked played, the count shows it),
 * except the pill's latest: a refused pill keeps its newest tap (not marked played; a newer tap on it replaces it, so the ones
 * between never play) and gets in line; when a slot frees for it, that latest tap plays. The line is newest tap first, so after a burst
 * the most recent tap plays next. A long press waits at most REACTION_RECEIVE_BIG_WAIT_MS (2 s) for the one big slot, then plays as a tap, so a burst
 * of long presses never becomes a queue of big plays. A pill whose big play saw another pill's long press downgraded that way plays its
 * next tap small too, so a pill that keeps getting long presses leaves the big slot to the others' next one. REACTION_RECEIVE_LATEST=0
 * drops them all.
 * A tap that waited off screen longer than RECEIVE_PLAY_TTL_MS is dropped the same way when its pill is seen, and so is a small tap on
 * an emoji the pill no longer counts. A small tap on an emoji counted past the pill's CHIP_ICONS icons plays over the pill (`.chat-react-float`).
 * After a received play ends the pill rests before the next: under a flood every pull brings a newer tap, and without the rest
 * every pill would animate without a break. The rest follows the load when the play ends: 300 ms when the workers are calm, up
 * to REACTION_RECEIVE_COOLDOWN_MS (2 s) when they are busy or the page's share is nearly full (receive-rules.ts, step 18).
 * Scroll rules (receive-rules.ts): no play starts while the thread scrolls fast (9b), the pill must stay half seen a moment
 * first (9c), the pills that may play start one at a time, REACTION_START_STAGGER_MS apart (stagger), and a play whose pill
 * has left the screen stops (19). A received play still running after RECEIVE_PLAY_MAX_MS is stopped the same way: its renderer
 * never answered (a worker that hangs without an error), and the pill would hold its slot and play nothing more.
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
  // This pill's place in the budget's line while the share is full (one per pill, so a re-run keeps it) and the slot freed for it;
  // `handed` changing runs the start again, which plays the pill's latest tap.
  const heldSize = useRef<PlaySize>('small');
  const handedSlot = useRef<{ size: PlaySize; release: () => void } | null>(null);
  const [handed, setHanded] = useState(0);
  // A long press waiting in the big line: when REACTION_RECEIVE_BIG_WAIT_MS since it arrived runs out, the start runs again and plays it as a tap.
  const [bigWaitUntil, setBigWaitUntil] = useState<number | null>(null);
  // The page's downgrade count when this pill's big play started; past its end, `yieldBig` makes its next play small if it grew.
  const bigFrom = useRef<number | null>(null);
  const yieldBig = useRef(false);
  useEffect(() => {
    if (bigWaitUntil === null) return;
    const t = setTimeout(() => setHanded((n) => n + 1), Math.max(0, bigWaitUntil - Date.now()));
    return () => clearTimeout(t);
  }, [bigWaitUntil]);
  const latest = useMemo<LatestTap>(() => ({
    play(release) {
      handedSlot.current = { size: heldSize.current, release };
      setHanded((n) => n + 1);
    },
  }), []);
  /** The pill wants no play now: it leaves the line and a slot handed to it goes back. */
  const giveBack = useCallback(() => {
    budget.forget(latest);
    handedSlot.current?.release();
    handedSlot.current = null;
  }, [budget, latest]);
  const rev = unplayed?.rev ?? 0;
  const reactKey = unplayed?.reactKey ?? null;
  const big = unplayed?.effect === 'big';
  const at = unplayed?.at;
  const counted = reactKey !== null && totalsOf(reacts).some((t) => t.key === reactKey);
  const config = useReactionConfig();
  const { receivePlay, receiveLatest, receiveCooldownMs, receiveBigWaitMs, scrollRules, dwellMs, scrollSettleMs, offscreenStopMs, adaptiveRest } = config;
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
    if (!seen || reactKey === null || rev <= markedRev.current || waits) {
      giveBack();
      return;
    }
    /** Starts the play or drops it; false when the pill waits in line with its latest tap (not marked played). */
    const start = () => {
      // A long press that waited REACTION_RECEIVE_BIG_WAIT_MS for the one big slot plays as a tap.
      const late = big && at !== undefined && Date.now() - at >= receiveBigWaitMs;
      if (late) budget.downgrade();
      // Another pill's long press was downgraded during this pill's last big play: this play is small.
      const size: PlaySize = big && !late && !yieldBig.current ? 'big' : 'small';
      // Stale: it arrived long before anyone could see it; the count already shows it. A small tap the pill does not count has nothing to play on.
      const stale = (at !== undefined && Date.now() - at > RECEIVE_PLAY_TTL_MS) || (size === 'small' && !counted);
      const given = handedSlot.current;
      handedSlot.current = null;
      // The slot of the play this one replaces (restart) goes first, so the pill can take it again.
      free();
      let got: (() => void) | null = null;
      if (given && given.size === size && !stale) got = given.release;
      else given?.release();
      if (!got && !stale) {
        heldSize.current = size;
        got = budget.take(size, receiveLatest ? latest : undefined, at);
      }
      if (!got && !stale && receiveLatest) {
        setPlay(null);
        setBigWaitUntil(size === 'big' && at !== undefined ? at + receiveBigWaitMs : null);
        return false;
      }
      setBigWaitUntil(null);
      yieldBig.current = false;
      bigFrom.current = got && size === 'big' ? budget.downgrades() : null;
      budget.forget(latest);
      markedRev.current = rev;
      report.current?.(rev);
      slot.current = got;
      setPlay(got ? { reactKey, size, nonce: -rev } : null);
      return got !== null;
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
        return start();
      });
    };
    check();
    return () => {
      clearTimeout(timer);
      giveUp?.();
    };
  }, [seen, seenSince, reactKey, rev, big, at, counted, waits, handed, budget, receiveLatest, receiveBigWaitMs, latest, free, giveBack, scrollRules, gate, pacer, dwellMs, scrollSettleMs]);
  useEffect(() => () => {
    free();
    giveBack();
  }, [free, giveBack]);
  const done = useCallback(() => {
    if (bigFrom.current !== null) yieldBig.current = budget.downgrades() > bigFrom.current;
    bigFrom.current = null;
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
  // The power ladder went to minimal (a share of 0 for this size): the play stops now and the pill shows the still with its count,
  // so the worker drawing it goes idle and, past the first two, is stopped (only that gives its memory back).
  const playSize = play?.size ?? null;
  useEffect(() => {
    if (playSize === null) return;
    return budget.onLimits((limits) => {
      if (limits[playSize] === 0) done();
    });
  }, [playSize, budget, done]);
  // A play whose done never resolves: stopped like 19, so its slot goes back and the pill plays its next tap.
  const nonce = play?.nonce ?? null;
  useEffect(() => {
    if (nonce === null) return;
    const t = setTimeout(done, RECEIVE_PLAY_MAX_MS);
    return () => clearTimeout(t);
  }, [nonce, done]);
  return { play, done };
}

/**
 * The pill's count grew: a new number for its key, so the count's span mounts again and its CSS bump (thread.css, scale 1 → 1.15 → 1,
 * transform only) plays once. It never touches the renderer, the workers or the received share, so it also shows the taps that
 * arrive while the pill rests. Not on the first draw, and not when it shrinks; prefers-reduced-motion turns the bump off in CSS.
 */
function useCountBump(total: number): number {
  const { countBump } = useReactionConfig();
  const [bump, setBump] = useState(0);
  const last = useRef(total);
  useEffect(() => {
    if (countBump && total > last.current) setBump((n) => n + 1);
    last.current = total;
  }, [total, countBump]);
  return bump;
}

/** How long a floated play's still icon fades out after its play ended (thread.css `chat-react-float-out`). */
const FLOAT_LEAVE_MS = 220;

/**
 * The floated play that just ended: its still icon stays FLOAT_LEAVE_MS while it fades out, so the float does not blink away.
 * It holds no slot and no renderer: the play's end already freed them.
 */
function useFloatLeave(floating: ReactFlash | null): ReactFlash | null {
  const [leaving, setLeaving] = useState<ReactFlash | null>(null);
  const last = useRef<ReactFlash | null>(null);
  useEffect(() => {
    if (floating) {
      last.current = floating;
      setLeaving(null);
      return;
    }
    const ended = last.current;
    last.current = null;
    if (!ended) return;
    setLeaving(ended);
    const t = setTimeout(() => setLeaving(null), FLOAT_LEAVE_MS);
    return () => clearTimeout(t);
  }, [floating]);
  return leaving;
}

/**
 * A message's reacts on its bubble: the most tapped icons and the sum of everyone's taps (every number on screen is
 * a sum of taps). It only shows: a click opens the reactions dialog, hovering shows nothing, and pressing an icon sends
 * nothing (a tap goes through the round react button or the bar). Pending while my taps are on their way. `flash` plays
 * once per nonce; if the pill is not drawn yet (my first tap is on its way), it plays when the pill appears.
 */
export function ReactChip({ reacts, viewer, flash, onUnplayedSeen, onSpotlight, onEffectPlay, onClear }: {
  reacts: ChatViewReacts;
  viewer: string | null;
  /** My own tap's play on this pill: small on the tapped icon, or big over the bubble (long press). */
  flash?: ReactFlash | null;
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
  // The pill's button exists only while something is counted: the seen-observer must wait for it, not attach to nothing.
  const hasTaps = reacts.rows.some((r) => r.count > 0);
  // Which received taps animate on which pill (mine: anyone's; someone else's: the author's own and mine from another device) is
  // decided where the log is folded (react-state.ts `foldLogRows`): a tap that reaches `unplayed` plays on any pill.
  const playing = useUnplayedPlay(chip, hasTaps, reacts, onUnplayedSeen);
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
  // Not counted yet (my first tap on its way): it waits for the pill to count it.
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
  // A small play on an emoji the pill counts but does not show (past its CHIP_ICONS icons) floats over the pill's total instead:
  // the pill keeps its width and its top icons, and the play still ends, so it never holds the pill's slot.
  const shown = totals.slice(0, CHIP_ICONS);
  const floating = live?.size === 'small' && !shown.some((t) => t.key === live.reactKey) && totals.some((t) => t.key === live.reactKey)
    ? live : null;
  const leaving = useFloatLeave(floating);
  if (total === 0 && !reacts.failed && !reacts.sending) return null;
  const end = (nonce: number) => () => (nonce < 0 ? playing.done() : setEnded(nonce));
  const words = totals.map((t) => `${labelOf(t.key)} ${t.count}`).join(', ');
  return (
    <span className="chat-frame" data-testid="message-reacts"
      data-status={reacts.pending ? 'pending' : reacts.sending ? 'sending' : reacts.failed ? 'failed' : 'confirmed'}>
      {total > 0 && (
        <button ref={chip} type="button" className="chat-react-chip" aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Reactions: ${words}${reacts.pending ? ', sending' : ''}`} onClick={() => setOpen(true)}>
          {shown.map((t) => live?.size === 'small' && live.reactKey === t.key
            ? <ReactionLottie key={`${t.key}:${live.nonce}`} reactKey={t.key} size={CHIP_ICON_PX} clip="tap" onDone={end(live.nonce)} />
            : <ReactIcon key={t.key} reactKey={t.key} size={CHIP_ICON_PX} />)}
          <span key={bump} className={bump > 0 ? 'chat-react-total chat-react-bump' : 'chat-react-total'} data-testid="react-total">{capCount(total)}</span>
        </button>
      )}
      {floating && total > 0 && (
        <span className="chat-react-float" data-testid="reaction-float" aria-hidden="true">
          <ReactionLottie key={`${floating.reactKey}:${floating.nonce}`} reactKey={floating.reactKey} size={CHIP_ICON_PX} clip="tap"
            onDone={end(floating.nonce)} />
        </span>
      )}
      {!floating && leaving && total > 0 && (
        <span key={leaving.nonce} className="chat-react-float chat-react-float-out" aria-hidden="true">
          <ReactIcon reactKey={leaving.reactKey} size={CHIP_ICON_PX} />
        </span>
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

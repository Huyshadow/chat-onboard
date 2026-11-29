import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, Fragment, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import { REACT_LONG_PRESS_MS } from '@shared/limits';
import type { ChatViewReacts } from '@shared/domain/chat-view';
import { avatarInitial, hueOf } from '../utils/model';
import { usePillSeen } from '../hooks/use-pill-seen';
import { CustomReacts, FrameCatalogue, ReactIcon } from './ReactIcon';
import { ReactionLottie } from './ReactionLottie';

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
/** CSS px of a react icon on the pill. */
const CHIP_ICON_PX = 14;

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
 */
function useUnplayedPlay(pill: RefObject<Element | null>, reacts: ChatViewReacts, onSeen: ((rev: number) => void) | undefined, onUnread: ((rev: number) => void) | undefined) {
  const unplayed = onSeen ? (reacts.unplayed ?? null) : null;
  // v1/5 (spec 6.6): an unread reaction is seen when its pill is (C4); the READ goes out once per rev, after the play above started.
  const unreadRev = onUnread ? (reacts.unread?.rev ?? null) : null;
  const seen = usePillSeen(pill, unplayed !== null || unreadRev !== null);
  const [play, setPlay] = useState<ReactFlash | null>(null);
  const markedRev = useRef(0);
  const report = useRef(onSeen);
  report.current = onSeen;
  const rev = unplayed?.rev ?? 0;
  const reactKey = unplayed?.reactKey ?? null;
  const big = unplayed?.effect === 'big';
  useEffect(() => {
    if (!seen || reactKey === null || rev <= markedRev.current) return;
    markedRev.current = rev;
    setPlay({ reactKey, size: big ? 'big' : 'small', nonce: -rev });
    report.current?.(rev);
  }, [seen, reactKey, rev, big]);
  const readMarked = useRef(0);
  const reportUnread = useRef(onUnread);
  reportUnread.current = onUnread;
  useEffect(() => {
    if (!seen || unreadRev === null || unreadRev <= readMarked.current) return;
    readMarked.current = unreadRev;
    reportUnread.current?.(unreadRev);
  }, [seen, unreadRev]);
  const done = useCallback(() => setPlay(null), []);
  return { play, done };
}

/**
 * A message's reacts on its bubble: the most tapped icons and the sum of everyone's taps (every number on screen is
 * a sum of taps). Opens the reactions dialog. Pending while my taps are on their way. `flash` plays once per nonce;
 * if the pill is not drawn yet (my first tap is on its way), it plays when the pill appears.
 */
export function ReactChip({ reacts, viewer, flash, sender, onUnplayedSeen, onUnreadSeen, onSpotlight }: {
  reacts: ChatViewReacts;
  viewer: string | null;
  /** My own tap's play on this pill: small on the tapped icon, or big over the bubble (long press). */
  flash?: ReactFlash | null;
  /** Who wrote the message: only its author's page plays an unplayed tap (spec 5.6). */
  sender?: string;
  /** The unplayed tap started playing (or could not): mark it played through `rev`. Without it nothing plays. */
  onUnplayedSeen?(rev: number): void;
  /** The unread reaction's pill is in view with the window active (C4): the READ of it goes out through `rev`. */
  onUnreadSeen?(rev: number): void;
  /** Another member's long press started its big play here: the row puts the message in the spotlight. */
  onSpotlight?(): void;
}) {
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const [ended, setEnded] = useState<number | null>(null);
  const [burstAt, setBurstAt] = useState<{ nonce: number; x: number; y: number } | null>(null);
  const authorsPill = viewer !== null && sender === viewer;
  const playing = useUnplayedPlay(chip, reacts, authorsPill ? onUnplayedSeen : undefined, authorsPill ? onUnreadSeen : undefined);
  const spotlight = useRef(onSpotlight);
  spotlight.current = onSpotlight;
  const receivedBig = playing.play?.size === 'big' ? playing.play.nonce : null;
  useEffect(() => {
    if (receivedBig !== null) spotlight.current?.();
  }, [receivedBig]);
  const totals = totalsOf(reacts);
  const total = totals.reduce((n, t) => n + t.count, 0);
  // My own tap's play first; otherwise the receiver's play of another member's tap.
  const live = (flash && flash.nonce !== ended ? flash : null) ?? playing.play;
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
    <span className="chat-frame" data-testid="message-reacts" data-status={reacts.pending ? 'pending' : reacts.sending ? 'sending' : reacts.failed ? 'failed' : 'confirmed'}>
      {total > 0 && (
        <button ref={chip} type="button" className="chat-react-chip" aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Reactions: ${words}${reacts.pending ? ', sending' : ''}`} onClick={() => setOpen((o) => !o)}>
          {totals.slice(0, CHIP_ICONS).map((t) => live?.size === 'small' && live.reactKey === t.key
            ? <ReactionLottie key={`${t.key}:${live.nonce}`} reactKey={t.key} size={CHIP_ICON_PX} clip="tap" onDone={end(live.nonce)} />
            : <ReactIcon key={t.key} reactKey={t.key} size={CHIP_ICON_PX} />)}
          <span className="chat-react-total" data-testid="react-total">{total}</span>
        </button>
      )}
      {reacts.failed && <small className="chat-meta chat-failed"> Not saved</small>}
      {/* A8: a tap kept from before a restart is being resent; it is not in the database yet and is not counted. */}
      {reacts.sending && <small className="chat-meta chat-sending" data-testid="react-sending"> sending…</small>}
      {open && <ReactionsDialog reacts={reacts} viewer={viewer} onClose={() => { setOpen(false); chip.current?.focus(); }} />}
      {live?.size === 'big' && burstAt?.nonce === live.nonce && createPortal(
        <span className="chat-react-burst" data-testid="reaction-burst" aria-hidden="true" style={{ left: `${burstAt.x}px`, top: `${burstAt.y}px` }}>
          <ReactionLottie key={live.nonce} reactKey={live.reactKey} size={CHIP_ICON_PX} clip="big" onDone={end(live.nonce)} />
        </span>,
        document.body,
      )}
    </span>
  );
}

/**
 * Who reacted, laid out like Zalo PC's "Biểu cảm": a modal with the tabs down the left ("All" and one per react, each
 * with its taps) and the people on the right, each with an avatar, a name and their taps. Names only (I am "You").
 * Reads what the device keeps, so it works offline. Closes on ✕, Escape or a press outside it.
 */
export function ReactionsDialog({ reacts, viewer, onClose }: { reacts: ChatViewReacts; viewer: string | null; onClose(): void }) {
  const [tab, setTab] = useState<string | null>(null);
  const titleId = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const totals = totalsOf(reacts);
  const all = totals.reduce((n, t) => n + t.count, 0);
  const users = new Map<string, { key: string; count: number }[]>();
  for (const r of reacts.rows) {
    if (tab !== null && r.reactKey !== tab) continue;
    const list = users.get(r.userId) ?? [];
    list.push({ key: r.reactKey, count: r.count });
    users.set(r.userId, list);
  }
  const sum = (list: { count: number }[]) => list.reduce((n, x) => n + x.count, 0);
  const rows = [...users].sort((a, b) => sum(b[1]) - sum(a[1]) || (a[0] < b[0] ? -1 : 1));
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
          <div role="tablist" aria-orientation="vertical" className="chat-reactions-tabs">
            <button type="button" role="tab" aria-selected={tab === null} onClick={() => setTab(null)}>
              <span>All</span> <span className="chat-reactions-count">{all}</span>
            </button>
            {totals.map((t) => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} aria-label={`${labelOf(t.key)} ${t.count}`} onClick={() => setTab(t.key)}>
                <ReactIcon reactKey={t.key} size={20} className="chat-reactions-glyph" /> <span className="chat-reactions-count">{t.count}</span>
              </button>
            ))}
          </div>
          <ul className="chat-reactions-rows" role="tabpanel">
            {rows.map(([userId, list]) => {
              const name = userId === viewer ? 'You' : userId;
              return (
                <li key={userId} data-testid="reaction-row" data-hue={hueOf(userId)}>
                  <span className="chat-avatar" aria-hidden="true">{avatarInitial(userId)}</span>
                  <span className="chat-reactions-name">{name}</span>
                  <span className="chat-reactions-taps">
                    {list.sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1)).map((x) => (
                      <span key={x.key} aria-label={`${labelOf(x.key)} ${x.count}`}>
                        <ReactIcon reactKey={x.key} size={16} />{x.count}
                      </span>
                    ))}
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

/**
 * Opens on a sent message. Each pick is one tap (+1 of that react for me) and shows at once; the picker stays open
 * so taps can follow each other (the lane sums them). Hovering the bubble, a right-click or a double-click on it opens it too. Each time it opens, every choice plays its hover clip once. Hovering or focusing a choice loops its hover play on this
 * device only; nothing is sent until it is picked. A click sends a tap with a small play on the pill; a held
 * choice grows, and at 400 ms it sends one tap and the big play shows over the pill while the choice keeps growing
 * and the bar fades out.
 * Leaving the choice (or a cancelled press) before then sends nothing. A press anywhere outside it, or Escape, closes it.
 */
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
    if (disabled || open) return;
    cancelClosing();
    setIntro(new Set(list.map((r) => r.id)));
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSignal]);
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
  return (
    // Zalo PC: a round like button on the bubble's bottom corner, shown while the message is hovered or focused.
    <span ref={root} className="chat-frame-picker" data-open={open || undefined}>
      <button ref={trigger} type="button" className="chat-frame-trigger" aria-label="React to message" aria-haspopup="menu" aria-expanded={open}
        disabled={disabled} onClick={() => {
          // Set with the opening itself (not in an effect after it): one render opens the bar and starts the plays.
          cancelClosing();
          if (!open) setIntro(new Set(list.map((r) => r.id)));
          setOpen(!open);
        }}>
        {myKey ? <ReactIcon reactKey={myKey} size={14} /> : <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 7.2 7.6 2.3c.9 0 1.6.8 1.4 1.7L8.6 6.2h3.6c.9 0 1.6.9 1.4 1.8l-1 4.6c-.2.7-.8 1.2-1.5 1.2H5Z" />
          <path d="M2.4 7.2H5v6.6H2.4Z" />
        </svg>}
      </button>
      {open && (
        <span role="menu" aria-label="Pick a reaction" className="chat-frame-menu" data-closing={launch !== null || undefined} data-custom-tab={custom ? tab : undefined}>
          {custom && (
            <span role="tablist" aria-label="Reaction sets" className="chat-frame-tabs">
              <button type="button" role="tab" aria-selected={tab === 'all'} onClick={() => setTab('all')}>All</button>
              <button type="button" role="tab" aria-selected={tab === 'mine'} onClick={() => setTab('mine')}>My reacts</button>
            </span>
          )}
          {list.map((r) => (
            <Fragment key={r.id}>
              <button type="button" role="menuitem" aria-label={r.label}
                data-playing={playing === r.id || undefined}
                data-holding={holding === r.id || undefined}
                data-launch={launch === r.id || undefined}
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
                  ? <ReactIcon reactKey={r.key} size={24} />
                  : <ReactionLottie reactKey={r.key} size={24} clip={playing === r.id || intro.has(r.id) ? 'hover' : null}
                    loop={playing === r.id} onDone={playing === r.id ? undefined : () => endIntro(r.id)} />}
              </button>
              {tab === 'mine' && custom?.onDelete && (
                <span className="chat-react-item-actions">
                  <button type="button" aria-label={`Replace ${r.label}`} onClick={() => { setOpen(false); custom.onAdd(r.key); }}>Replace</button>
                  <button type="button" aria-label={`Delete ${r.label}`} onClick={() => custom.onDelete?.(r.key)}>Delete</button>
                </span>
              )}
            </Fragment>
          ))}
          {custom && tab === 'mine' && (
            <button type="button" role="menuitem" className="chat-react-add" aria-label="Add custom react" title="Add custom react"
              onClick={() => {
                setOpen(false);
                custom.onAdd();
              }}>+</button>
          )}
          {tab === 'mine' && !!custom?.uploads?.length && (
            <span className="chat-react-upload-status" role="status">
              {custom.uploads.map((upload) => (
                <span key={upload.uploadId}>
                  {upload.name} · {upload.status === 'uploading' ? 'Uploading' : upload.status === 'processing' ? 'Processing' : (
                    upload.error === 'too_big' ? 'Larger than 10 MB' : upload.error === 'bad_format' ? 'Unsupported file format' : 'Upload rejected'
                  )}
                  {upload.status === 'rejected' && custom.onDismiss && (
                    <button type="button" aria-label={`Dismiss ${upload.name}`} onClick={() => custom.onDismiss?.(upload.uploadId)}>Dismiss</button>
                  )}
                </span>
              ))}
            </span>
          )}
          {mine && (
            // Zalo PC: a small round ✕ at the end of the bar, named by its tooltip.
            <button type="button" role="menuitem" className="chat-react-clear" aria-label="Remove my reactions" title="Remove my reactions"
              onClick={() => {
                setOpen(false);
                onClear();
              }}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
            </button>
          )}
        </span>
      )}
    </span>
  );
}

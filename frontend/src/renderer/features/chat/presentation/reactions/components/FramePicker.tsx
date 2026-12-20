import { type CSSProperties, createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import { REACT_LONG_PRESS_MS, REACT_LONG_PRESS_WANT_MS } from '@shared/limits';
import { CustomReacts, FrameCatalogue, ReactIcon } from './ReactIcon';
import { ReactionLottie } from './ReactionLottie';
import { labelOf } from './react-totals';
import { ReactPartSourceContext } from '../part-source';
import { usePageProbe } from '../../shared/page-probe-context';
import { partUrl } from '@renderer/lib/reaction-anim/assets/part-url';
import { useReactionConfig, useReactionRenderer } from '../renderer-context';
import type { ReactionRenderer } from '@renderer/lib/reaction-anim/core/renderer';

/**
 * The seeded reacts, drawn still (`idle.webp`, or the glyph when this build has no file): what the picker lists
 * until the device keeps a catalogue from the server. Nothing plays on arrival (spec step 8); the author sees one play when the pill is seen (spec 5.6).
 */
export const FRAME_REACTS = SEEDED_REACTS;
/** How many builtins the bar shows (the first by id); the chevron's panel lists every one. */
export const BAR_REACTS = 6;
/** The panel's grid columns; matches `grid-template-columns` of `.chat-frame-menu[data-wide]` in thread.css. */
const PANEL_COLUMNS = 8;
const seededLabel = new Map<string, string>(SEEDED_REACTS.map((r) => [r.key, r.label]));

interface FrameReact { id: string; key: string; label: string; custom?: boolean }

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
    // A builtin's name is the server's (`chat reacts load`), so a react added there needs no app change.
    const builtins = stored?.filter((r) => r.ownerId === null && !r.deleted) ?? [];
    const list = builtins.length ? builtins.map((r) => ({ id: r.id, key: r.key, label: r.name || seededLabel.get(r.key) || labelOf(r.key) })) : FRAME_REACTS;
    return { list, byId: new Map(list.map((r) => [r.id, r])) };
  }, [stored]);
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
 * How many open-time plays start per animation frame. Each play makes a canvas and hands it to a worker (~1 ms, ~4 ms on a slow
 * CPU), so the panel's 26 at once were a long task; a few per frame spread them over the pop-in, as Telegram plays each icon as it appears.
 */
const INTRO_PER_FRAME = 3;
/** The panel's pop-in order (thread.css): top row first, right before left; the open-time plays follow it. */
const waveOrder = (i: number) => Math.floor(i / PANEL_COLUMNS) * 2 + PANEL_COLUMNS - 1 - (i % PANEL_COLUMNS);
/** Room a react's name needs above the bar (thread.css: the label sits 34 px above its react). */
const TIP_ROOM = 34;
/** How far the bar's bottom sits above the bubble's bottom: over the react button and its tail (thread.css `.chat-frame-menu` bottom). */
const BAR_LIFT = 30;
/** The least space kept between the bar and the thread's side when it is nudged back in. */
const NUDGE_GAP = 8;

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

/** Renderers already asked to warm: one ask per page renderer, however many messages show a picker. */
const warmed = new WeakSet<ReactionRenderer>();
/**
 * The first picker open used to start the animation workers inside its click (a cold-start long task). Telegram loads its picker
 * icons while the pointer rests on a message; here the worker pool starts in the first idle time after a picker is on screen.
 */
function useWarmRenderer(): void {
  const renderer = useReactionRenderer();
  useEffect(() => {
    if (!renderer.warm || warmed.has(renderer)) return;
    // Marked when it runs, not when asked: a picker unmounted before the idle time leaves the next one to ask (warm is idempotent).
    const warm = () => {
      if (warmed.has(renderer)) return;
      warmed.add(renderer);
      renderer.warm?.();
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm, { timeout: 2000 });
      return () => cancelIdleCallback(id);
    }
    const t = setTimeout(warm, 200);
    return () => clearTimeout(t);
  }, [renderer]);
}
/**
 * True while a full panel is open on the page: hovering another message then leaves it be (the way to it can cross the next bubble), and a press
 * outside closes it. One flag per page, made by the page entry (page-services.tsx) and shared by every picker through context.
 */
export type WidePanelOpen = { current: boolean };
export const WidePanelOpenContext = createContext<WidePanelOpen | null>(null);

export function FramePicker({ disabled, mine, myKey, onTap, onClear, onPlayed, openSignal = 0 }: ReactPickerProps) {
  useWarmRenderer();
  const provided = useContext(WidePanelOpenContext);
  // Without a provider (a test that renders one picker) the flag is this picker's own.
  const own = useRef<WidePanelOpen>({ current: false });
  const widePanelOpen = provided ?? own.current;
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
  // REACTION_MY_REACTS: the "My reacts" tab is off for now; the panel keeps its "All" tab.
  const { myReacts } = useReactionConfig();
  const [tab, setTab] = useState<'all' | 'mine'>('all');
  // The bar (the first BAR_REACTS and a chevron) is the way in; the chevron opens the full panel (header, grid of every builtin, tabs). My reacts only exist there.
  const [expanded, setExpanded] = useState(false);
  // "Manage…": the Replace and Delete badges stay on every tile instead of showing on hover alone.
  const [manage, setManage] = useState(false);
  const wide = !!custom && (expanded || tab === 'mine');
  const list = tab === 'mine' ? mineList : wide ? builtins : builtins.slice(0, BAR_REACTS);
  const endIntro = (id: string) => setIntro((s) => {
    if (!s.has(id)) return s;
    const next = new Set(s);
    next.delete(id);
    return next;
  });
  // Opening plays every choice's hover clip once, a few choices per frame (INTRO_PER_FRAME) in the pop-in's order.
  const introWave = useRef<number | null>(null);
  const stopIntroWave = () => {
    if (introWave.current !== null) cancelAnimationFrame(introWave.current);
    introWave.current = null;
  };
  const startIntro = (ids: readonly string[]) => {
    stopIntroWave();
    let at = Math.min(INTRO_PER_FRAME, ids.length);
    setIntro(new Set(ids.slice(0, at)));
    const step = () => {
      introWave.current = null;
      const batch = ids.slice(at, at + INTRO_PER_FRAME);
      at += batch.length;
      setIntro((s) => new Set([...s, ...batch]));
      if (at < ids.length) introWave.current = requestAnimationFrame(step);
    };
    if (at < ids.length) introWave.current = requestAnimationFrame(step);
  };
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const press = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A press held REACT_LONG_PRESS_WANT_MS asks for the long press's parts; released before that (a tap), it asks for nothing.
  const pressWant = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPress = () => {
    if (press.current !== null) clearTimeout(press.current);
    press.current = null;
    if (pressWant.current !== null) clearTimeout(pressWant.current);
    pressWant.current = null;
    setHolding(null);
  };
  const cancelClosing = () => {
    if (closing.current !== null) clearTimeout(closing.current);
    closing.current = null;
    setLaunch(null);
  };
  useEffect(() => () => { cancelPress(); cancelClosing(); stopIntroWave(); }, []);
  // A0 → A1 from the bubble: open (once per request), play each choice's hover clip once; nothing is sent.
  const asked = useRef(openSignal);
  useEffect(() => {
    if (openSignal === asked.current) return;
    asked.current = openSignal;
    if (disabled || open || widePanelOpen.current) return;
    cancelClosing();
    startIntro(list.map((r) => r.id));
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSignal]);
  // Each opening starts from the bar.
  useEffect(() => {
    if (open) return;
    stopIntroWave();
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
  // The full panel shows every builtin: the chat side downloads their parts in the background (low priority, stills first), once per
  // opening, so the tiles and their clips are on the device before the pointer reaches them.
  const parts = useContext(ReactPartSourceContext);
  const panelKeys = wide && tab === 'all' ? builtins.map((r) => r.key).join(',') : '';
  useEffect(() => {
    if (open && panelKeys) parts.prefetch?.(panelKeys.split(','));
  }, [open, panelKeys, parts]);
  // Panel tiles whose opening hover could not play (no clip on the device yet): each plays it once, when its clip is saved while the
  // panel is still open (the preload after sign-in or the panel's prefetch), so a first opening animates every react it can.
  const stored = useContext(FrameCatalogue);
  const hasHover = (key: string) => stored?.find((r) => r.key === key)?.parts?.hover !== undefined;
  // A press held REACT_LONG_PRESS_WANT_MS may become a long press: its effect and activate are asked for at once, so the rest of the hold
  // covers their download. The long press reads the catalogue as it is when it fires (react.long_press says whether the effect made it).
  const probe = usePageProbe();
  const storedNow = useRef(stored);
  storedNow.current = stored;
  const effectOnDevice = (key: string) => {
    const row = storedNow.current?.find((r) => r.key === key);
    return row?.parts?.effect !== undefined || partUrl(key, row, 'effect', parts.url) !== null;
  };
  const wantLongPress = (key: string) => {
    const row = storedNow.current?.find((r) => r.key === key);
    for (const part of ['effect', 'activate'] as const) if (row?.parts?.[part] === undefined && partUrl(key, row, part, parts.url) === null) parts.want?.(key, part);
  };
  const missedIntro = useRef(new Set<string>());
  useEffect(() => {
    if (!open || !panelKeys) {
      missedIntro.current.clear();
      return;
    }
    const ready = builtins.filter((r) => missedIntro.current.has(r.id) && hasHover(r.key)).map((r) => r.id);
    if (ready.length === 0) return;
    for (const id of ready) missedIntro.current.delete(id);
    setIntro((s) => new Set([...s, ...ready]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored, open, panelKeys, builtins]);
  useEffect(() => {
    if (!open || !wide) return;
    widePanelOpen.current = true;
    return () => { widePanelOpen.current = false; };
  }, [open, wide, widePanelOpen]);
  // The full panel opens upward, where the bar was, so the pointer that pressed the chevron is already on it (below, reaching it would
  // cross the next message, whose hover opens its own bar and closes this one). With less room above than the panel is tall, and more
  // below, it opens downward instead; the thread's scroll box clips it at the composer, so room below counts only up to there.
  // The bar's react names show above each react; on the top message the scroll box clips them there, so they show below (tipBelow).
  // The bar and the panel hang over the react button and grow away from it; on a short bubble near the thread's edge they would leave
  // the scroll box, so they slide back in (nudge) and the tail moves along to stay over the button.
  const menu = useRef<HTMLSpanElement>(null);
  const [flip, setFlip] = useState(false);
  const [tipBelow, setTipBelow] = useState(false);
  const [nudge, setNudge] = useState(0);
  useLayoutEffect(() => {
    const panel = menu.current;
    const bubble = panel?.offsetParent;
    if (!open || !panel || !(bubble instanceof HTMLElement)) { setFlip(false); setTipBelow(false); setNudge(0); return; }
    let box: HTMLElement | null = panel.parentElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    if (!box) return;
    const room = box.getBoundingClientRect();
    const at = bubble.getBoundingClientRect();
    // Where the menu's far edge lands without a nudge (thread.css: 12 px past the bubble's corner on the button's side).
    const mineSide = panel.closest('.chat-message')?.getAttribute('data-mine') === 'true';
    const over = mineSide ? at.left - 12 + panel.offsetWidth - (room.right - NUDGE_GAP) : room.left + NUDGE_GAP - (at.right + 12 - panel.offsetWidth);
    setNudge(Math.max(0, Math.round(over)));
    if (!wide) {
      setFlip(false);
      setTipBelow(at.bottom - BAR_LIFT - panel.offsetHeight - room.top < TIP_ROOM);
      return;
    }
    const above = at.bottom - BAR_LIFT - room.top;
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
          if (!open) startIntro(list.map((r) => r.id));
          setOpen(!open);
        }}>
        {myKey ? <ReactIcon reactKey={myKey} size={18} /> : <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 14C3 10.5 2 7 3.5 5 5 3.2 7.2 3.5 8 5.2 8.8 3.5 11 3.2 12.5 5 14 7 13 10.5 8 14z" />
        </svg>}
      </button>
      {open && (
        <span ref={menu} role="menu" aria-label="Pick a reaction" className="chat-frame-menu" data-reaction-row="" data-flip={flip || undefined} data-tip-below={(!wide && tipBelow) || undefined} data-closing={launch !== null || undefined} data-custom-tab={custom ? tab : undefined}
          data-wide={wide || undefined} data-manage={(wide && manage) || undefined}
          style={nudge ? ({ '--rx-nudge': `${nudge}px` } as CSSProperties) : undefined}>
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
          {list.map((r, i) => (
            // --i, --col and --row time each react's pop-in: along the bar as it unrolls, diagonally down the panel's grid (thread.css).
            <span key={r.id} className="chat-frame-cell" data-label={r.label}
              style={{ '--i': i, '--col': i % PANEL_COLUMNS, '--row': Math.floor(i / PANEL_COLUMNS) } as CSSProperties}>
              <button type="button" role="menuitem" aria-label={r.label} data-testid="reaction-btn"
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
                  pressWant.current = setTimeout(() => {
                    pressWant.current = null;
                    wantLongPress(r.key);
                  }, REACT_LONG_PRESS_WANT_MS);
                  press.current = setTimeout(() => {
                    press.current = null;
                    setHolding(null);
                    setPlaying(null);
                    probe?.observer()?.emit('react.long_press', { react_key: r.key, effect_ready: effectOnDevice(r.key) });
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
                    onDone={playing === r.id ? undefined : (outcome) => {
                      endIntro(r.id);
                      if (outcome === 'failed' && panelKeys && !hasHover(r.key)) missedIntro.current.add(r.id);
                    }}
                    wantParts={!(panelKeys && intro.has(r.id) && playing !== r.id)} hoverFallback={playing === r.id} />}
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
            // Telegram's category footer: icon-only tabs, named by aria-label and their tooltip.
            <span className="chat-frame-foot">
              {wide && (
                <span role="tablist" aria-label="Reaction sets" className="chat-frame-tabs">
                  <button type="button" role="tab" aria-label="All" title="All" aria-selected={tab === 'all'} onClick={() => setTab('all')}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1.5" /><rect x="9" y="2" width="5" height="5" rx="1.5" /><rect x="2" y="9" width="5" height="5" rx="1.5" /><rect x="9" y="9" width="5" height="5" rx="1.5" /></svg>
                  </button>
                  {myReacts && (
                    <button type="button" role="tab" aria-label="My reacts" title="My reacts" aria-selected={tab === 'mine'} onClick={() => setTab('mine')}>
                      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.5" r="3" /><path d="M2.5 14c.5-3 2.8-4.5 5.5-4.5s5 1.5 5.5 4.5z" /></svg>
                    </button>
                  )}
                </span>
              )}
              <button type="button" className="chat-frame-more" aria-label={wide ? 'Fewer reacts' : 'More reacts'} aria-expanded={wide}
                onClick={() => {
                  if (wide) setTab('all');
                  // Opening the panel: every react plays its hover clip once as it appears (Telegram's appear play), not only the bar's six.
                  else startIntro(builtins.map((r, i) => ({ id: r.id, at: waveOrder(i) })).sort((a, b) => a.at - b.at).map((r) => r.id));
                  setExpanded(!wide);
                  setManage(false);
                }}>
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d={wide ? 'M3 10l5-5 5 5' : 'M3 6l5 5 5-5'} /></svg>
              </button>
            </span>
          )}
        </span>
      )}
    </span>
  );
}

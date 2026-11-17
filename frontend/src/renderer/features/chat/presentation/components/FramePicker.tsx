import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { SEEDED_REACTS } from '@shared/domain/chat-domain';
import type { ChatViewReact, ChatViewReacts } from '@shared/domain/chat-view';

/**
 * The six seeded reacts, drawn as static glyphs: what the picker lists until the device keeps a catalogue from the
 * server. Receivers never see an animation (no autoplay, spec step 8).
 */
export const FRAME_REACTS = SEEDED_REACTS;

interface FrameReact { id: string; label: string; glyph: string }

const glyphByKey = new Map<string, string>(FRAME_REACTS.map((r) => [r.key, r.glyph]));
const labelOf = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);
const glyphOf = (key: string) => glyphByKey.get(key) ?? '◻️';

/**
 * The stored react catalogue (REACTS_RESULT), ordered by id. Until there are files to draw, a react shows the glyph
 * of its key; a key without one is drawn as a neutral static frame.
 */
export const FrameCatalogue = createContext<readonly ChatViewReact[] | undefined>(undefined);

function useFrameReacts(): { list: readonly FrameReact[]; byId: ReadonlyMap<string, FrameReact> } {
  const stored = useContext(FrameCatalogue);
  return useMemo(() => {
    const list = stored?.length ? stored.map((r) => ({ id: r.id, label: labelOf(r.key), glyph: glyphByKey.get(r.key) ?? '◻️' })) : FRAME_REACTS;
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

/**
 * A message's reacts on its bubble: the most tapped icons and the sum of everyone's taps (every number on screen is
 * a sum of taps). Opens the reactions dialog. Pending while my taps are on their way.
 */
export function ReactChip({ reacts, viewer }: { reacts: ChatViewReacts; viewer: string | null }) {
  const [open, setOpen] = useState(false);
  const totals = totalsOf(reacts);
  const total = totals.reduce((n, t) => n + t.count, 0);
  if (total === 0 && !reacts.failed) return null;
  const words = totals.map((t) => `${labelOf(t.key)} ${t.count}`).join(', ');
  return (
    <span className="chat-frame" data-testid="message-reacts" data-status={reacts.pending ? 'pending' : reacts.failed ? 'failed' : 'confirmed'}>
      {total > 0 && (
        <button type="button" className="chat-react-chip" aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Reactions: ${words}${reacts.pending ? ', sending' : ''}`} onClick={() => setOpen((o) => !o)}>
          {totals.slice(0, CHIP_ICONS).map((t) => <span key={t.key} aria-hidden="true">{glyphOf(t.key)}</span>)}
          <span className="chat-react-total" data-testid="react-total">{total}</span>
        </button>
      )}
      {reacts.failed && <small className="chat-meta chat-failed"> Not saved</small>}
      {open && <ReactionsDialog reacts={reacts} viewer={viewer} onClose={() => setOpen(false)} />}
    </span>
  );
}

/**
 * Who reacted (Zalo's "Biểu cảm"): an "All" tab and one tab per react, each row a member's name and their taps.
 * Names only, no avatars. Reads what the device keeps, so it works offline.
 */
export function ReactionsDialog({ reacts, viewer, onClose }: { reacts: ChatViewReacts; viewer: string | null; onClose(): void }) {
  const [tab, setTab] = useState<string | null>(null);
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
  return (
    <span role="dialog" aria-label="Reactions" className="chat-reactions-dialog" data-testid="reactions-dialog">
      <span role="tablist" className="chat-reactions-tabs">
        <button type="button" role="tab" aria-selected={tab === null} onClick={() => setTab(null)}>All {all}</button>
        {totals.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} aria-label={`${labelOf(t.key)} ${t.count}`} onClick={() => setTab(t.key)}>
            <span aria-hidden="true">{glyphOf(t.key)}</span> {t.count}
          </button>
        ))}
      </span>
      <ul className="chat-reactions-rows">
        {rows.map(([userId, list]) => (
          <li key={userId} data-testid="reaction-row">
            <span className="chat-reactions-name">{userId === viewer ? 'You' : userId}</span>
            {list.sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1)).map((x) => (
              <span key={x.key} aria-label={`${labelOf(x.key)} ${x.count}`}>
                <span aria-hidden="true">{glyphOf(x.key)}</span>{x.count}
              </span>
            ))}
          </li>
        ))}
      </ul>
      <button type="button" className="chat-link" onClick={onClose}>Close</button>
    </span>
  );
}

interface ReactPickerProps {
  disabled: boolean;
  /** Whether I have reacts on the message (shown or pending): offers "Remove my reactions". */
  mine: boolean;
  /** My most tapped react on the message: the like button shows it, as Zalo PC does. */
  myKey?: string;
  onTap(reactId: string): void;
  onClear(): void;
}

/**
 * Opens on a sent message. Each pick is one tap (+1 of that react for me) and shows at once; the picker stays open
 * so taps can follow each other (the engine sums them). Hovering or focusing a choice plays it on this device only;
 * nothing is sent until it is picked. A press anywhere outside it, or Escape, closes it.
 */
export function FramePicker({ disabled, mine, myKey, onTap, onClear }: ReactPickerProps) {
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const { list } = useFrameReacts();
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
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
        disabled={disabled} onClick={() => setOpen((o) => !o)}>
        {myKey ? <span aria-hidden="true">{glyphOf(myKey)}</span> : <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 7.2 7.6 2.3c.9 0 1.6.8 1.4 1.7L8.6 6.2h3.6c.9 0 1.6.9 1.4 1.8l-1 4.6c-.2.7-.8 1.2-1.5 1.2H5Z" />
          <path d="M2.4 7.2H5v6.6H2.4Z" />
        </svg>}
      </button>
      {open && (
        <span role="menu" aria-label="Pick a reaction" className="chat-frame-menu">
          {list.map((r) => (
            <button key={r.id} type="button" role="menuitem" aria-label={r.label}
              data-playing={playing === r.id || undefined}
              onPointerEnter={() => setPlaying(r.id)} onPointerLeave={() => setPlaying(null)}
              onFocus={() => setPlaying(r.id)} onBlur={() => setPlaying(null)}
              onClick={() => onTap(r.id)}>
              <span aria-hidden="true">{r.glyph}</span>
            </button>
          ))}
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

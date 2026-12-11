import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ChatViewReacts } from '@shared/domain/chat-view';
import { avatarInitial, capCount, hueOf } from '@renderer/features/chat/presentation/shared/model';
import { useMemberNames } from '../member-names-context';
import { ReactIcon } from './ReactIcon';
import { OTHERS, labelOf, totalsOf } from './react-totals';

/**
 * Who reacted, in Zalo PC's "Biểu cảm" modal: tabs along the top ("All" and one per react, each with its taps, the active
 * one underlined in blue) and the people below, each with an avatar, a name and, on the right, each react they used with
 * ×taps, in the message's order (the tabs' order, so a tie never reshuffles a row). My row comes first, on a tinted card.
 * Names only (I am "You", others their display name from the chat's members, or their account when the device has none):
 * the view keeps no time per tap, so no time-ago line. On someone else's message the device knows
 * the taps of members it cannot name are one "Others" row, drawn last. With `onClear`, each react of
 * mine has its own ✕ that removes that react only. Reads what the device keeps, so it works offline. Closes on ✕, Escape or a press outside it.
 */
export function ReactionsDialog({ reacts, viewer, onClear, onClose }: { reacts: ChatViewReacts; viewer: string | null; onClear?(reactKey: string): void; onClose(): void }) {
  const [picked, setTab] = useState<string | null>(null);
  const names = useMemberNames();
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
              const name = me ? 'You' : others ? 'Others' : names.get(userId) || userId;
              const taps = sum(list);
              const clearable = me && onClear !== undefined;
              return (
                <li key={userId} data-testid="reaction-row" data-hue={hueOf(userId)} data-me={me || undefined} data-others={others || undefined}>
                  <span className="chat-avatar" aria-hidden="true">
                    {others
                      ? <svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor"><circle cx="7.5" cy="7" r="3" /><circle cx="13.5" cy="7.5" r="2.4" /><path d="M2 16c0-3 2.5-5 5.5-5S13 13 13 16z" /><path d="M12.4 11.3c.4-.1.8-.1 1.1-.1 2.6 0 4.5 1.8 4.5 4.8h-3.6c0-1.9-.7-3.5-2-4.7z" /></svg>
                      : avatarInitial(names.get(userId) || userId)}
                  </span>
                  <span className="chat-reactions-who">
                    <span className="chat-reactions-id">
                      <span className="chat-reactions-name" title={me || others ? undefined : userId}>{name}</span>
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

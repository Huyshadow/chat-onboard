/**
 * "Mark all read" for the reactions of my messages in the open chat (spec 6.6, C2 → C6): READ goes out for each, no animation
 * plays. Shown only while the chat has a reaction not read yet.
 */
export function MarkReactionsRead({ count, onClick }: { count: number; onClick(): void }) {
  return (
    <div className="chat-react-markall" role="status">
      <span className="chat-react-markall-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21s-8-5.4-8-11a4.6 4.6 0 0 1 8-3 4.6 4.6 0 0 1 8 3c0 5.6-8 11-8 11z" /></svg>
      </span>
      <span className="chat-react-markall-text">{count === 1 ? '1 unread reaction' : `${count} unread reactions`}</span>
      <button type="button" aria-label="Mark all reactions read" onClick={onClick}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 12.5l5 5L21 6" /></svg>
        Mark all read
      </button>
    </div>
  );
}

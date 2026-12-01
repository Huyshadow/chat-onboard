/**
 * "Mark all read" for the reactions of my messages in the open chat (spec 6.6, C2 → C6): READ goes out for each, no animation
 * plays. Shown only while the chat has a reaction not read yet.
 */
export function MarkReactionsRead({ count, onClick }: { count: number; onClick(): void }) {
  return (
    <div className="chat-react-markall" role="status">
      <span>{count === 1 ? '1 unread reaction' : `${count} unread reactions`}</span>
      <button type="button" aria-label="Mark all reactions read" onClick={onClick}>Mark all read</button>
    </div>
  );
}

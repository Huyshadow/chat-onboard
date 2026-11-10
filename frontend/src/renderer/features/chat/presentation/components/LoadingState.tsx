/** A loading indicator that says what is loading: a spinner and a label, optionally with placeholder rows that
 * hold the list's shape so the page does not jump when the content arrives. Announced politely to screen readers. */
export function LoadingState({ label, rows = 0 }: { label: string; rows?: number }) {
  return (
    <div className="chat-loading" role="status" aria-live="polite">
      <span className="chat-loading-line">
        <span className="chat-spinner" aria-hidden="true" />
        <span className="chat-loading-label">{label}</span>
      </span>
      {rows > 0 && (
        <span className="chat-skeleton" aria-hidden="true">
          {Array.from({ length: rows }, (_, i) => (
            <span key={i} className="chat-skeleton-row">
              <span className="chat-skeleton-avatar" />
              <span className="chat-skeleton-lines"><span /><span /></span>
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

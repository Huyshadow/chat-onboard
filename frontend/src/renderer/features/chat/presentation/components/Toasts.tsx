import { TOAST_COPY, type Toast } from '../utils/send-status';

/** The toast of the open chat, if there is one (the hook keeps at most one per chat). */
export function Toasts({ toasts, convId }: { toasts: readonly Toast[]; convId: number }) {
  const shown = toasts.filter((t) => t.convId === convId);
  if (shown.length === 0) return null;
  return (
    <div className="chat-toasts">
      {shown.map((t) => (
        <p key={t.kind} className="chat-toast" role="alert" data-testid="chat-toast" data-kind={t.kind}>
          {TOAST_COPY[t.kind]}
        </p>
      ))}
    </div>
  );
}

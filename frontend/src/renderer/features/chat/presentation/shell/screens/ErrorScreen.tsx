import type { ReactNode } from 'react';
import type { ErrorIcon, ErrorTone } from '../../shared/ui-copy';

/** One full-pane error: an icon in the tone's tint, a heading, the plain-words sentence, the actions, and the state code
 *  for support. Any state that stops chat from opening uses it; the caller picks the copy and wires the buttons. */
export function ErrorScreen({ code, title, message, tone, icon, testId, children, error }: {
  code: string;
  title: string;
  message: string;
  tone: ErrorTone;
  icon: ErrorIcon;
  testId?: string;
  children?: ReactNode;
  error?: string | null;
}) {
  return (
    <div className="error-screen" data-testid={testId} data-state={code} data-tone={tone}>
      <div className="error-card">
        <span className="error-icon" aria-hidden="true">{ICONS[icon]}</span>
        <h2>{title}</h2>
        <p className="error-message">{message}</p>
        <div className="error-actions">{children}</div>
        {error && <p role="alert">{error}</p>}
        <p className="error-code">Error code: <code>{code}</code></p>
      </div>
    </div>
  );
}

const svg = (body: ReactNode) => (
  <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {body}
  </svg>
);

const ICONS: Record<ErrorIcon, ReactNode> = {
  lock: svg(
    <>
      <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
      <path d="M12 14.5v2" />
    </>,
  ),
  key: svg(
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="M11 12l8.5-8.5M16 7l2.5 2.5M14 9l2 2" />
    </>,
  ),
  update: svg(
    <>
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5" />
      <path d="M5 19.5h14" />
    </>,
  ),
  database: svg(
    <>
      <ellipse cx="12" cy="6" rx="7" ry="2.5" />
      <path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6" />
      <path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5" />
    </>,
  ),
};

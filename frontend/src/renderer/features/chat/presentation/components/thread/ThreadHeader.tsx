import { PresenceLabel } from '../PresenceLabel';
import { avatarInitial, hueOf } from '../../utils/model';

export interface ThreadHeaderProps {
  convId: number;
  /** What the account service calls it; null until known, and the number stands in. */
  title: string | null;
  kind: 'direct' | 'group' | null;
  memberCount: number | null;
  /** Whether the other person of a direct chat is online; undefined until the account service has answered. */
  presence: boolean | undefined;
  /** On a narrow window the thread replaces the list; Back returns to it. */
  onBack?(): void;
}

export function ThreadHeader({ convId, title, kind, memberCount, presence, onBack }: ThreadHeaderProps) {
  return (
    <header className="chat-thread-header" data-hue={hueOf(convId)} data-kind={kind ?? 'group'}>
      {onBack && (
        <button type="button" className="chat-back" aria-label="Back to conversations" onClick={onBack}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 4.5 6.5 10l5.5 5.5" />
          </svg>
        </button>
      )}
      <span className="chat-avatar" aria-hidden="true">{title ? avatarInitial(title) : convId}</span>
      <div>
        <h3>{title ?? `Conversation ${convId}`}</h3>
        <p className="chat-meta">
          {kind === 'direct' ? 'Direct message' : memberCount ? `${memberCount} members` : 'Group conversation'}
          {kind === 'direct' && <PresenceLabel online={presence} />}
        </p>
      </div>
    </header>
  );
}

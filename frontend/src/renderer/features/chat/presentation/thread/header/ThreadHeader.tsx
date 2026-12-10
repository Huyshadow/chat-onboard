import { useId } from 'react';
import { PresenceLabel } from './PresenceLabel';
import { avatarInitial, hueOf } from '../../shared/model';
import { unreadText } from '../../conversations/rail-rows';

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
  /** Unread messages in the other conversations, badged on Back; nothing when 0 or absent. */
  backUnread?: number | undefined;
}

export function ThreadHeader({ convId, title, kind, memberCount, presence, onBack, backUnread }: ThreadHeaderProps) {
  const unreadId = useId();
  const unread = backUnread !== undefined && backUnread > 0;
  return (
    <header className="chat-thread-header" data-hue={hueOf(convId)} data-kind={kind ?? 'group'}>
      {onBack && (
        <button type="button" className="chat-back" aria-label="Back to conversations" aria-describedby={unread ? unreadId : undefined} onClick={onBack}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 4.5 6.5 10l5.5 5.5" />
          </svg>
          {unread && (
            <>
              <span className="chat-back-badge" aria-hidden="true">
                {unreadText(backUnread)}
              </span>
              {/* The button's name stays "Back to conversations"; its description says how many are unread. */}
              <span id={unreadId} className="sr-only">
                {unreadText(backUnread)} unread
              </span>
            </>
          )}
        </button>
      )}
      <span className="chat-avatar" aria-hidden="true">{title ? avatarInitial(title) : convId}</span>
      <div>
        <h3>{title ?? `Conversation ${convId}`}</h3>
        <p className="chat-meta chat-thread-status">
          {kind === 'direct' ? 'Direct message' : memberCount ? `${memberCount} members` : 'Group conversation'}
          {kind === 'direct' && <PresenceLabel online={presence} />}
        </p>
      </div>
    </header>
  );
}

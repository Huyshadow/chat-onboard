import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChatStatus } from '@shared/ipc/channels/chat';
import type { IpcResult } from '@shared/ipc/errors';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import type { UploadProgress } from '../utils/attachment-display';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { Composer } from './Composer';
import { PresenceLabel } from './PresenceLabel';
import { MessageRow, type RowActions } from './MessageRow';
import { chatMessageFor } from '../utils/ui-copy';
import { avatarInitial, continuesGroup, hueOf, rowKey } from '../utils/model';
import { useConversationMessages } from '../hooks/useConversationMessages';
import { useScrollAnchor } from '../hooks/useScrollAnchor';

export interface ConversationViewProps {
  access: DesktopRendererAccess;
  identity: string;
  convId: number;
  cache: ChatCachePort | null;
  visible: boolean;
  sendBlockedBy?: string | undefined;
  /** On a narrow window the thread replaces the list; Back returns to it. */
  onBack?(): void;
  /** What the account service calls it; null until known, and the number stands in. */
  title?: string | null;
  kind?: 'direct' | 'group' | null;
  memberCount?: number | null;
  /** Whether the other person of a direct chat is online; undefined until the account service has answered. */
  presence?: boolean | undefined;
}

export function ConversationView({ access, identity, convId, cache, visible, sendBlockedBy, onBack, title = null, kind = null, memberCount = null, presence }: ConversationViewProps) {
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ReadonlyMap<string, UploadProgress>>(new Map());
  // Bumped each time chat comes back online: an image that failed while offline gets another try.
  const [onlineEpoch, setOnlineEpoch] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const scroll = useScrollAnchor(list);
  const { messages, hasMore, loadOlder } = useConversationMessages({ access, identity, convId, cache, visible, scroll, onError: setError });

  // Runs after React wrote the DOM but before the browser paints, so neither correction is visible.
  useLayoutEffect(() => scroll.settle(), [messages, scroll]);

  useEffect(
    () =>
      access.chat.onUploadProgress(({ clientMsgId, done, total }) => {
        setProgress((current) => {
          const next = new Map(current);
          if (done >= total) next.delete(clientMsgId);
          else next.set(clientMsgId, { done, total });
          return next;
        });
      }),
    [access],
  );

  useEffect(() => {
    let last: ChatStatus['state'] | null = null;
    return access.chat.onStatus((status) => {
      if (status.state === 'online' && last !== 'online') setOnlineEpoch((n) => n + 1);
      last = status.state;
    });
  }, [access]);

  const actions = useMemo<RowActions>(() => {
    const report = async (call: Promise<IpcResult<unknown, string>>) => {
      setError(null);
      const res = await call;
      if (!res.ok) setError(chatMessageFor(res.error.code));
    };
    return {
      retry: (clientMsgId) => void report(access.chat.retry(clientMsgId)),
      discard: (clientMsgId) => void report(access.chat.discard(clientMsgId)),
      save: (mediaId) => void report(access.chat.saveAttachment(mediaId)),
      onMediaLoad: scroll.onMediaLoad,
    };
  }, [access, scroll]);

  return (
    <section aria-label={title ?? `Conversation ${convId}`} className="chat-conv">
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
      <ol className="chat-messages" ref={list} onScroll={scroll.onScroll}>
        {hasMore === true && <LoadOlder root={list} onLoad={loadOlder} />}
        {messages.map((m, i) => (
          <MessageRow
            key={rowKey(m)}
            message={m}
            continued={continuesGroup(messages, i)}
            // Only an attachment uses the epoch; a row without one must not re-render on every reconnect.
            onlineEpoch={m.attachment ? onlineEpoch : 0}
            progress={m.clientMsgId ? progress.get(m.clientMsgId) : undefined}
            actions={actions}
            showSender={kind !== 'direct'}
          />
        ))}
      </ol>
      <div className="chat-dock">
        {error && <p role="alert">{error}</p>}
        <Composer access={access} identity={identity} convId={convId} cache={cache} sendBlockedBy={sendBlockedBy} placeholder={title ? `Message ${title}` : undefined} onError={setError} />
      </div>
    </section>
  );
}

function LoadOlder({ root, onLoad }: { root: RefObject<HTMLOListElement | null>; onLoad(): Promise<void> }) {
  const sentinel = useRef<HTMLLIElement>(null);

  // Chunked loading: when the top of the list scrolls into view, fetch the previous page.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !root.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void onLoad();
      },
      { root: root.current, rootMargin: '200px 0px 0px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [root, onLoad]);

  return (
    <>
      <li className="chat-older">
        <button type="button" className="btn-ghost" onClick={() => void onLoad()}>
          Load older messages
        </button>
      </li>
      <li ref={sentinel} aria-hidden="true" className="chat-sentinel" />
    </>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChatStatus } from '@shared/ipc/channels/chat';
import type { ChatViewReacts } from '@shared/domain/chat-view';
import type { ViewMessage } from '@renderer/features/chat/application/history-model';
import type { IpcResult } from '@shared/ipc/errors';
import type { DesktopRendererAccess } from '@renderer/features/chat/adapters/desktop/desktop-chat-access';
import type { UploadProgress } from '../utils/attachment-display';
import type { ChatCachePort } from '@renderer/features/chat/application/chat-access';
import { Composer } from './Composer';
import { ThreadHeader } from './thread/ThreadHeader';
import { MessageList } from './thread/MessageList';
import type { RowActions } from './thread/MessageRow';
import { chatMessageFor } from '../utils/ui-copy';
import { fromViewMessage } from '../utils/thread-message';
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
  /** Unread messages in the other conversations, badged on Back. */
  backUnread?: number | undefined;
}

export function ConversationView({ access, identity, convId, cache, visible, sendBlockedBy, onBack, title = null, kind = null, memberCount = null, presence, backUnread }: ConversationViewProps) {
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ReadonlyMap<string, UploadProgress>>(new Map());
  // Bumped each time chat comes back online: an image that failed while offline gets another try.
  const [onlineEpoch, setOnlineEpoch] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const scroll = useScrollAnchor(list);
  const { messages, hasMore, receipts, loadOlder, local } = useConversationMessages({ access, identity, convId, cache, visible, scroll, onError: setError });

  // Multi-react: what the chat process shows now (my pending taps included) beats the counts the page read from the
  // database, which only has what the server confirmed.
  const [live, setLive] = useState<ReadonlyMap<number, ChatViewReacts>>(new Map());
  useEffect(
    () =>
      access.chat.onMessageReacts((change) => {
        if (change.convId !== convId) return;
        setLive((current) => new Map(current).set(change.seq, change.reacts));
      }),
    [access, convId],
  );
  // The same message and view give back the same object, so a memoized row re-renders only when its reacts change.
  const merged = useRef(new WeakMap<ChatViewReacts, { base: ViewMessage; message: ViewMessage }>());
  const threadMessages = useMemo(
    () =>
      messages.map((m) => {
        const reacts = m.seq !== null ? live.get(m.seq) : undefined;
        if (!reacts) return fromViewMessage(m, identity);
        let hit = merged.current.get(reacts);
        if (hit?.base !== m) {
          hit = { base: m, message: { ...m, reacts } };
          merged.current.set(reacts, hit);
        }
        return fromViewMessage(hit.message, identity);
      }),
    [messages, live, identity],
  );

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
      react: (conv, seq, reactId, effect) => void report(access.chat.react({ convId: conv, seq, reactId, ...(effect && { effect }) })),
      clearReacts: (conv, seq) => void report(access.chat.clearReacts({ convId: conv, seq })),
      // A receiver play's mark (spec 5.6) is fire and forget on its own port channel: it neither clears nor shows an
      // error, so an animation never touches the alert. A refused mark may play once more later.
      markReactionPlayed: (conv, seq, rev) => void access.chat.markReactionPlayed({ convId: conv, seq, rev }).catch(() => undefined),
      discard: (clientMsgId) => void report(access.chat.discard(clientMsgId)),
      save: (mediaId) => void report(access.chat.saveAttachment(mediaId)),
      onMediaLoad: scroll.onMediaLoad,
    };
  }, [access, scroll]);

  return (
    <section aria-label={title ?? `Conversation ${convId}`} className="chat-conv">
      <ThreadHeader convId={convId} title={title} kind={kind} memberCount={memberCount} presence={presence} onBack={onBack} backUnread={backUnread} />
      <MessageList
        messages={threadMessages}
        receipts={receipts}
        seenBy={kind === 'direct' ? title : null}
        actions={actions}
        showSenders={kind !== 'direct'}
        onlineEpoch={onlineEpoch}
        progress={progress}
        listRef={list}
        onScroll={scroll.onScroll}
        extra={hasMore === true && <LoadOlder root={list} onLoad={loadOlder} />}
      />
      <div className="chat-dock">
        {error && <p role="alert">{error}</p>}
        <Composer access={access} identity={identity} convId={convId} cache={cache} sendBlockedBy={sendBlockedBy} placeholder={title ? `Message ${title}` : undefined} local={local} onError={setError} />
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

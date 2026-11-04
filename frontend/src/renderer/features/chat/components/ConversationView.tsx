import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChatStatus } from '../../../../shared/ipc/channels/chat';
import type { IpcResult } from '../../../../shared/ipc/errors';
import { desktop } from '../../../lib/desktop';
import type { UploadProgress } from '../utils/attachment-display';
import type { ChatCache } from '../cache/cache-db';
import { Composer } from './Composer';
import { MessageRow, type RowActions } from './MessageRow';
import { chatMessageFor } from '../utils/ui-copy';
import { continuesGroup, rowKey } from '../utils/model';
import { useConversationMessages } from '../hooks/useConversationMessages';
import { useScrollAnchor } from '../hooks/useScrollAnchor';

export interface ConversationViewProps {
  identity: string;
  convId: number;
  cache: ChatCache | null;
  visible: boolean;
  sendBlockedBy?: string | undefined;
}

export function ConversationView({ identity, convId, cache, visible, sendBlockedBy }: ConversationViewProps) {
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ReadonlyMap<string, UploadProgress>>(new Map());
  // Bumped each time chat comes back online: an image that failed while offline gets another try.
  const [onlineEpoch, setOnlineEpoch] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const scroll = useScrollAnchor(list);
  const { messages, hasMore, loadOlder } = useConversationMessages({ identity, convId, cache, visible, scroll, onError: setError });

  // Runs after React wrote the DOM but before the browser paints, so neither correction is visible.
  useLayoutEffect(() => scroll.settle(), [messages, scroll]);

  useEffect(
    () =>
      desktop.chat.onUploadProgress(({ clientMsgId, done, total }) => {
        setProgress((current) => {
          const next = new Map(current);
          if (done >= total) next.delete(clientMsgId);
          else next.set(clientMsgId, { done, total });
          return next;
        });
      }),
    [],
  );

  useEffect(() => {
    let last: ChatStatus['state'] | null = null;
    return desktop.chat.onStatus((status) => {
      if (status.state === 'online' && last !== 'online') setOnlineEpoch((n) => n + 1);
      last = status.state;
    });
  }, []);

  const actions = useMemo<RowActions>(() => {
    const report = async (call: Promise<IpcResult<unknown, string>>) => {
      setError(null);
      const res = await call;
      if (!res.ok) setError(chatMessageFor(res.error.code));
    };
    return {
      retry: (clientMsgId) => void report(desktop.chat.retry(clientMsgId)),
      discard: (clientMsgId) => void report(desktop.chat.discard(clientMsgId)),
      save: (mediaId) => void report(desktop.chat.saveAttachment(mediaId)),
      onMediaLoad: scroll.onMediaLoad,
    };
  }, [scroll]);

  return (
    <section aria-label={`Conversation ${convId}`} className="chat-conv">
      <header className="chat-thread-header">
        <span className="chat-avatar" aria-hidden="true">{convId}</span>
        <div><h3>Conversation {convId}</h3><p className="chat-meta">Group conversation</p></div>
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
          />
        ))}
      </ol>
      <div className="chat-dock">
        {error && <p role="alert">{error}</p>}
        <Composer identity={identity} convId={convId} cache={cache} sendBlockedBy={sendBlockedBy} onError={setError} />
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

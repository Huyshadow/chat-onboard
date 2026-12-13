import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatStatus, OperationResult } from '@renderer/features/chat/ports/desktop-chat';
import { MAX_REACT_BYTES } from '@shared/domain/chat-domain';
import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import type { ViewMessage } from '@renderer/features/chat/application/history/history-model';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';
import type { UploadProgress } from '../shared/attachment-display';
import { CustomReactControls } from '../reactions/components/CustomReactControls';
import type { CustomReactSubmit } from '../reactions/components/CustomReactDialog';
import { Composer } from '../composer/Composer';
import { ThreadHeader } from './header/ThreadHeader';
import { MessageList } from './messages/MessageList';
import { LoadOlder } from './messages/LoadOlder';
import type { RowActions } from './messages/MessageRow';
import { chatMessageFor } from '../shared/ui-copy';
import { fromViewMessage, keepSame } from './messages/thread-message';
import { chatBanner, connectionOf, toastFor } from './status/send-status';
import { useConversationMessages } from './messages/useConversationMessages';
import { useScrollAnchor } from './scroll/useScrollAnchor';
import { rowKey } from '../shared/model';
import { useReactEpoch } from './messages/useReactView';
import { createReactMerge } from './messages/react-merge';
import { useToasts } from './status/useToasts';
import { NetworkBanner } from './status/NetworkBanner';
import { Toasts } from './status/Toasts';
import { MemberNamesContext, useNamesOf } from '../reactions/member-names-context';

export interface ConversationViewProps {
  access: DesktopRendererAccess;
  identity: string;
  convId: number;
  visible: boolean;
  sendBlockedBy?: string | undefined;
  /** On a narrow window the thread replaces the list; Back returns to it. */
  onBack?(): void;
  /** What the account service calls it; null until known, and the number stands in. */
  title?: string | null;
  kind?: 'direct' | 'group' | null;
  memberCount?: number | null;
  /** Everyone who has been in the chat, named: the reactions dialog shows these names. */
  members?: readonly { userId: string; name: string }[] | undefined;
  /** Whether the other person of a direct chat is online; undefined until the account service has answered. */
  presence?: boolean | undefined;
  /** Unread messages in the other conversations, badged on Back. */
  backUnread?: number | undefined;
  /** The chat process's state (`ChatStatus.state`): "Waiting for network" and the stopped-engine banner read it. */
  connection?: ChatStatus['state'] | undefined;
}

export function ConversationView({ access, identity, convId, visible, sendBlockedBy, onBack, title = null, kind = null, memberCount = null, members, presence, backUnread, connection = 'online' }: ConversationViewProps) {
  const names = useNamesOf(members);
  const [error, setError] = useState<string | null>(null);
  const { toasts, show } = useToasts();
  const [progress, setProgress] = useState<ReadonlyMap<string, UploadProgress>>(new Map());
  // Bumped each time chat comes back online: an image that failed while offline gets another try.
  const [onlineEpoch, setOnlineEpoch] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const scroll = useScrollAnchor(list);
  const { messages, hasMore, receipts, loadOlder, local } = useConversationMessages({ access, identity, convId, visible, scroll, onError: setError });

  // v1/4 (§6.5): the rows show the database set; the Page's lane adds the +1 of taps on their way, and "sending…" after a
  // restart. The lane tells when a row draws differently; a message of mine that was ACKed since a tap was kept leaves its gate.
  const { reacts } = access;
  const epoch = useReactEpoch(reacts, convId);
  useEffect(() => {
    reacts.observe(messages.flatMap((m) => (m.mine && m.seq !== null && m.clientMsgId !== null ? [{ convId: m.convId, seq: m.seq, clientMsgId: m.clientMsgId, mine: true }] : [])));
  }, [reacts, messages]);
  // R2: the messages the view holds are what the receiver pulls (stale ones with them); closing the chat takes them back.
  useEffect(() => {
    reacts.viewing(convId, messages.flatMap((m) => (m.seq !== null ? [m.seq] : [])));
  }, [reacts, convId, messages]);
  useEffect(() => () => reacts.viewing(convId, null), [reacts, convId]);
  const merge = useRef(createReactMerge<ViewMessage>());
  const threadMessages = useMemo(
    () => messages.map((m) => fromViewMessage(merge.current(m, reacts.view({ convId: m.convId, seq: m.seq, clientMsgId: m.clientMsgId, mine: m.mine }, m.reacts, m.reactionRev)), identity)),
    // `epoch` is the lane's own change counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, reacts, identity, epoch],
  );

  const banner = chatBanner(connectionOf(connection).phase);

  // Runs after React wrote the DOM but before the browser paints, so neither correction is visible.
  // My own send always shows: the newest row, when it is mine and not yet sent, brings a reader scrolled up down to it.
  const newest = messages.at(-1);
  const ownSend = newest?.mine && newest.state !== 'sent' ? rowKey(newest) : null;
  useLayoutEffect(() => scroll.settle(ownSend), [messages, scroll, ownSend]);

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
    let limited = false;
    return access.chat.onStatus((status) => {
      if (status.state === 'online' && last !== 'online') setOnlineEpoch((n) => n + 1);
      last = status.state;
      // R3: a RATE_LIMITED that lasts is announced once, when this chat enters it; a short one only keeps its bubbles 🕒.
      const send = status.sends?.find((s) => s.convId === convId);
      const nowLimited = send?.sendState === 'rate_limited';
      if (send && nowLimited && !limited) {
        const toast = toastFor({ type: 'sendState', convId, state: 'rate_limited', ...(send.retryAfterMs !== undefined && { retryAfterMs: send.retryAfterMs }) });
        if (toast) show(toast);
      }
      limited = nowLimited;
    });
  }, [access, convId, show]);

  const [reactLibrary, setReactLibrary] = useState<{ catalogue: ChatViewReact[]; uploads: ChatViewReactUpload[] }>();
  useEffect(() => {
    let version = 0;
    const load = () => {
      const requested = ++version;
      void access.chat.reactUploads().then((result) => {
        if (requested === version && result.ok) setReactLibrary((held) => keepSame(held, result.data));
      }, () => undefined);
    };
    const stopLibrary = access.chat.onReactLibraryChanged(load);
    const stopStatus = access.chat.onStatus((status) => {
      if (status.state === 'online') load();
    });
    load();
    return () => { version++; stopLibrary(); stopStatus(); };
  }, [access]);

  const submitReact = useCallback(async ({ file, still, name, replacesKey }: CustomReactSubmit) => {
    setError(null);
    try {
      const bytes = file.size <= MAX_REACT_BYTES ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
      const result = await access.chat.reactUpload({
        name, size: file.size, bytes,
        ...(still && { still: new Uint8Array(await still.arrayBuffer()) }),
        ...(replacesKey !== undefined && { replacesKey }),
      });
      if (!result.ok) setError(chatMessageFor(result.error.code));
      return result.ok;
    } catch {
      setError('Could not read the custom react file.');
      return false;
    }
  }, [access]);

  const changeReactLibrary = useCallback((call: Promise<OperationResult<unknown, string>>) => {
    setError(null);
    void call.then((result) => {
      if (!result.ok) setError(chatMessageFor(result.error.code));
    }, () => setError(chatMessageFor('E_CHAT_UNAVAILABLE')));
  }, []);
  const dismissReact = useCallback((uploadId: string) => changeReactLibrary(access.chat.reactDismiss({ uploadId })), [access, changeReactLibrary]);
  const deleteReact = useCallback((reactKey: string) => changeReactLibrary(access.chat.reactDelete({ reactKey })), [access, changeReactLibrary]);

  const actions = useMemo<RowActions>(() => {
    const report = async (call: Promise<OperationResult<unknown, string>>) => {
      setError(null);
      const res = await call;
      if (!res.ok) setError(chatMessageFor(res.error.code));
    };
    return {
      retry: (clientMsgId) => void report(access.chat.retry(clientMsgId)),
      // A tap shows at once (the lane's +1) and goes out in the next REACT batch; nothing here can fail (A2, §6.5).
      react: (target, reactKey, effect) => void access.reacts.tap(target, { reactKey, op: 'add', ...(effect && { effect }) }),
      clearReacts: (target, reactKey) => void access.reacts.tap(target, { reactKey: reactKey ?? null, op: 'clear' }),
      // A receiver play's mark (spec 5.6) is fire and forget: it neither clears nor shows an error, so an animation never
      // touches the alert. A refused mark may play once more later.
      markReactionPlayed: (conv, seq, rev) => access.reacts.played(conv, seq, rev),
      discard: (clientMsgId) => void report(access.chat.discard(clientMsgId)),
      save: (mediaId) => void report(access.chat.saveAttachment(mediaId)),
      onMediaLoad: scroll.onMediaLoad,
    };
  }, [access, scroll]);

  return (
    <MemberNamesContext.Provider value={names}>
    <section aria-label={title ?? `Conversation ${convId}`} className="chat-conv">
      <ThreadHeader convId={convId} title={title} kind={kind} memberCount={memberCount} presence={presence} onBack={onBack} backUnread={backUnread} />
      <CustomReactControls me={identity} catalogue={reactLibrary?.catalogue} uploads={reactLibrary?.uploads}
        submit={submitReact} dismiss={dismissReact} remove={deleteReact}>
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
      </CustomReactControls>
      <div className="chat-dock">
        <NetworkBanner banner={banner} />
        <Toasts toasts={toasts} convId={convId} />
        {error && <p role="alert">{error}</p>}
        <Composer access={access} convId={convId} sendBlockedBy={sendBlockedBy} placeholder={title ? `Message ${title}` : undefined} local={local} onError={setError} onToast={show} />
      </div>
    </section>
    </MemberNamesContext.Provider>
  );
}

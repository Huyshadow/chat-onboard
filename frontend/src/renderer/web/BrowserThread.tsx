import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserAction, BrowserUploadProgress } from '../features/chat/application/browser-chat';
import type { PageReacts } from '../features/chat/application/page-reacts';
import { CustomReactControls } from '../features/chat/presentation/components/CustomReactControls';
import { MarkReactionsRead } from '../features/chat/presentation/components/MarkReactionsRead';
import { useReactAttention } from '../features/chat/presentation/hooks/useReactAttention';
import type { CustomReactSubmit } from '../features/chat/presentation/components/CustomReactDialog';
import { ReactStillUrl } from '../features/chat/presentation/components/ReactIcon';
import { ComposerView } from '../features/chat/presentation/components/thread/ComposerView';
import { LoadOlder } from '../features/chat/presentation/components/thread/LoadOlder';
import { MessageList } from '../features/chat/presentation/components/thread/MessageList';
import type { RowActions } from '../features/chat/presentation/components/thread/MessageRow';
import { ThreadHeader } from '../features/chat/presentation/components/thread/ThreadHeader';
import { useReactEpoch } from '../features/chat/presentation/hooks/useReactView';
import { useScrollAnchor } from '../features/chat/presentation/hooks/useScrollAnchor';
import { reactStillUrls } from '../features/chat/adapters/web/react-still-urls';
import { webMediaUrl } from '../features/chat/presentation/utils/attachment-display';
import { fromChatViewMessage, keepUnchanged, type ThreadMessage } from '../features/chat/presentation/utils/thread-message';
import { chatMessageFor } from '../features/chat/presentation/utils/ui-copy';
import { chatBanner, connectionOf, type Toast } from '../features/chat/presentation/utils/send-status';
import { NetworkBanner } from '../features/chat/presentation/components/NetworkBanner';
import { Toasts } from '../features/chat/presentation/components/Toasts';

export interface ThreadControls {
  draft: string;
  setDraft(draft: string): void;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
  /** Queues a picked file with the draft as its caption. */
  sendFile(file: File): Promise<void>;
  /** The toasts on screen ("Sending too fast"); each chat shows its own. */
  toasts?: readonly Toast[];
}

interface BrowserThreadProps {
  snapshot: ChatViewSnapshot;
  selected: number;
  conversation: { title: string | null; kind: 'direct' | 'group' | null; memberCount: number | null; presence: boolean | undefined };
  busy: boolean;
  /** Upload progress by clientMsgId, for the rows still uploading. */
  progress: ReadonlyMap<string, BrowserUploadProgress>;
  controls: ThreadControls;
  onBack(): void;
  /** Unread messages in the other conversations, badged on Back. */
  backUnread?: number | undefined;
  /** v1/5 (R8): my messages of this chat with a reaction not read yet (the list's badge). */
  reactUnread?: number | undefined;
  /** "Load older" (G7), as on the desktop: shown while the chat may have older rows. */
  older?: { has: boolean; load(beforeShow: () => void): Promise<void> } | undefined;
  /** v1/4: the page's reaction lane; without it rows draw the database set and offer no picker. */
  reacts?: PageReacts | undefined;
}

/** The server decides what is served inline; `?download=1` asks for the bytes as a file under the name the sender gave. */
function download(mediaId: string, name: string) {
  const href = webMediaUrl(mediaId);
  if (!href) return;
  const link = document.createElement('a');
  link.href = `${href}?download=1`;
  link.download = name;
  link.click();
}

export function BrowserThread({ snapshot, selected, conversation, busy, progress, controls, onBack, backUnread, reactUnread = 0, older, reacts }: BrowserThreadProps) {
  useReactAttention(reacts, selected);
  const { title, kind, memberCount, presence } = conversation;
  const { draft, setDraft, act, sendFile } = controls;
  const input = useRef<HTMLInputElement>(null);
  // Why a pick was turned away before it reached the Worker; the Worker's own refusals show in the shell's alert.
  const [pickError, setPickError] = useState<string | null>(null);
  useEffect(() => setPickError(null), [selected]);
  // Rows are memoized on their message: an unchanged message keeps last snapshot's object, so a react re-renders one row.
  const shown = useRef<ReadonlyMap<string, ThreadMessage>>(new Map());
  // v1/4 (§6.5): a row shows the database set; the page's lane adds the +1 of taps on their way and "sending…" after a restart.
  const epoch = useReactEpoch(reacts, selected);
  const messages = useMemo(() => {
    const next = keepUnchanged(shown.current, snapshot.messages.filter((m) => m.convId === selected).map((m) => {
      const row = fromChatViewMessage(m, snapshot.user);
      const view = reacts?.view({ convId: m.convId, seq: m.seq, clientMsgId: row.clientMsgId, mine: row.mine }, m.reacts, m.reactionRev);
      return view ? { ...row, reacts: view, viewer: snapshot.user } : row;
    }));
    shown.current = new Map(next.map((m) => [m.key, m]));
    return next;
    // `epoch` is the lane's own change counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.messages, snapshot.user, selected, reacts, epoch]);
  useEffect(() => {
    if (!reacts) return;
    reacts.observe(snapshot.messages.flatMap((m) => (m.convId === selected && m.seq !== null && m.sender === snapshot.user ? [{ convId: m.convId, seq: m.seq, clientMsgId: m.key, mine: true }] : [])));
  }, [reacts, snapshot.messages, snapshot.user, selected]);
  // R2: the messages the page holds are what the receiver pulls (stale ones with them); leaving the chat takes them back.
  useEffect(() => {
    reacts?.viewing(selected, snapshot.messages.flatMap((m) => (m.convId === selected && m.seq !== null ? [m.seq] : [])));
  }, [reacts, snapshot.messages, selected]);
  useEffect(() => () => reacts?.viewing(selected, null), [reacts, selected]);
  const banner = chatBanner(connectionOf(snapshot.state).phase);
  // Like the desktop: a reader at the bottom follows new messages; one scrolled up to read stays put.
  const list = useRef<HTMLOListElement>(null);
  const scroll = useScrollAnchor(list);
  // The receipt line under my last message adds height too, without the messages changing.
  useLayoutEffect(() => scroll.settle(), [messages, snapshot.receipts, scroll]);
  // The older rows are prepended with the reader's line kept in place, as on the desktop.
  const loadOlder = older?.load;
  const onLoadOlder = useCallback(() => loadOlder?.(() => scroll.captureAnchor()) ?? Promise.resolve(), [loadOlder, scroll]);

  // Rows are memoized on their actions, so these must keep one identity; `act` itself is new on every render.
  const latestAct = useRef(act);
  latestAct.current = act;
  const actions = useMemo<RowActions>(() => ({
    retry: (clientMsgId) => void latestAct.current({ type: 'retry', clientMsgId }),
    discard: (clientMsgId) => void latestAct.current({ type: 'discard', clientMsgId }),
    // A tap shows at once (the lane's +1) and goes out in the next REACT batch; nothing here can fail (A2, §6.5).
    ...(reacts && {
      react: (target, reactKey, effect) => void reacts.tap(target, { reactKey, op: 'add', ...(effect && { effect }) }),
      clearReacts: (target) => void reacts.tap(target, { reactKey: null, op: 'clear' }),
      markReactionPlayed: (convId, seq, rev) => reacts.played(convId, seq, rev),
      reactSeen: (convId, seq) => void reacts.attention.seen(convId, seq),
    }),
    save: download,
    mediaUrl: webMediaUrl,
    saveLabel: 'Download',
    onMediaLoad: scroll.onMediaLoad,
  }), [scroll, reacts]);

  const submitReact = useCallback((pick: CustomReactSubmit) => latestAct.current({ type: 'reactUpload', ...pick }), []);
  const dismissReact = useCallback((uploadId: string) => void latestAct.current({ type: 'reactDismiss', uploadId }), []);
  const deleteReact = useCallback((reactKey: string) => void latestAct.current({ type: 'reactDelete', reactKey }), []);

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // So the same file can be picked again, after a refusal or a discard.
    event.target.value = '';
    if (!file) return;
    if (file.size === 0) setPickError(chatMessageFor('E_ATTACHMENT_UNREADABLE'));
    else if (file.size > MAX_UPLOAD_BYTES) setPickError(chatMessageFor('E_ATTACHMENT_TOO_LARGE'));
    else {
      setPickError(null);
      void sendFile(file);
    }
  }

  return (
    <section className="chat-conv" aria-label="Conversation">
      <ThreadHeader convId={selected} title={title} kind={kind} memberCount={memberCount} presence={presence} onBack={onBack} backUnread={backUnread} />
      {reacts && Math.max(reactUnread, reacts.attention.count(selected)) > 0 && (
        <MarkReactionsRead count={Math.max(reactUnread, reacts.attention.count(selected))} onClick={() => reacts.attention.markAllRead(selected)} />
      )}
      <ReactStillUrl.Provider value={reactStillUrls.url}>
        <CustomReactControls key={snapshot.user} me={snapshot.user} catalogue={snapshot.reacts} uploads={snapshot.reactUploads}
          submit={submitReact} dismiss={dismissReact} remove={deleteReact}>
          <MessageList
            messages={messages}
            receipts={snapshot.receipts ?? null}
            seenBy={kind === 'direct' ? title : null}
            actions={actions}
            progress={progress}
            busy={busy}
            showSenders={kind !== 'direct'}
            emptyText="No messages yet. Say hello!"
            listRef={list}
            onScroll={scroll.onScroll}
            extra={older?.has === true && <LoadOlder root={list} onLoad={onLoadOlder} />}
          />
        </CustomReactControls>
      </ReactStillUrl.Provider>
      <div className="chat-dock">
        <NetworkBanner banner={banner} />
        <Toasts toasts={controls.toasts ?? []} convId={selected} />
        {pickError && <p role="alert">{pickError}</p>}
        <input ref={input} type="file" hidden onChange={onPick} />
        <ComposerView draft={draft} onDraftChange={setDraft} onSend={() => void controls.send()} onAttach={() => input.current?.click()} busy={busy} />
      </div>
    </section>
  );
}

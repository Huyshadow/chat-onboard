import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserAction, BrowserUploadProgress } from '../../features/chat/application/access/browser-chat';
import type { PageReacts } from '../../features/chat/application/reactions/page-reacts';
import { CustomReactControls } from '../../features/chat/presentation/reactions/components/CustomReactControls';
import type { CustomReactSubmit } from '../../features/chat/presentation/reactions/components/CustomReactDialog';
import { ReactStillUrl } from '../../features/chat/presentation/reactions/components/ReactIcon';
import { ComposerView } from '../../features/chat/presentation/composer/ComposerView';
import { LoadOlder } from '../../features/chat/presentation/thread/messages/LoadOlder';
import { MessageList } from '../../features/chat/presentation/thread/messages/MessageList';
import type { RowActions } from '../../features/chat/presentation/thread/messages/MessageRow';
import { ThreadHeader } from '../../features/chat/presentation/thread/header/ThreadHeader';
import { useReactEpoch } from '../../features/chat/presentation/thread/messages/useReactView';
import { useScrollAnchor } from '../../features/chat/presentation/thread/scroll/useScrollAnchor';
import { webMediaUrl } from '../../features/chat/presentation/shared/attachment-display';
import { fromChatViewMessage, keepUnchanged, type ThreadMessage } from '../../features/chat/presentation/thread/messages/thread-message';
import { chatMessageFor } from '../../features/chat/presentation/shared/ui-copy';
import { chatBanner, connectionOf, type Toast } from '../../features/chat/presentation/thread/status/send-status';
import { NetworkBanner } from '../../features/chat/presentation/thread/status/NetworkBanner';
import { Toasts } from '../../features/chat/presentation/thread/status/Toasts';
import { MemberNamesContext, useNamesOf } from '@renderer/features/chat/presentation/reactions/member-names-context';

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
  conversation: { title: string | null; kind: 'direct' | 'group' | null; memberCount: number | null; members?: readonly { userId: string; name: string }[]; presence: boolean | undefined };
  busy: boolean;
  /** Upload progress by clientMsgId, for the rows still uploading. */
  progress: ReadonlyMap<string, BrowserUploadProgress>;
  controls: ThreadControls;
  onBack(): void;
  /** Unread messages in the other conversations, badged on Back. */
  backUnread?: number | undefined;
  /** "Load older" (G7), as on the desktop: shown while the chat may have older rows. */
  older?: { has: boolean; load(beforeShow: () => void): Promise<void> } | undefined;
  /** v1/4: the page's reaction lane; without it rows draw the database set and offer no picker. */
  reacts?: PageReacts | undefined;
  /** The custom react stills the Worker downloaded, as blob URLs (`adapters/web/react-still-urls.ts`, given by `web/main.tsx`). */
  stillUrl?: ((mediaId: string) => string | null) | undefined;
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

const noStill = (): string | null => null;

export function BrowserThread({ snapshot, selected, conversation, busy, progress, controls, onBack, backUnread, older, reacts, stillUrl = noStill }: BrowserThreadProps) {
  const { title, kind, memberCount, members, presence } = conversation;
  const names = useNamesOf(members);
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
  // My own send always shows: the newest row, when it is mine and not yet sent, brings a reader scrolled up down to it.
  const newest = messages.at(-1);
  const ownSend = newest?.mine && newest.state !== 'sent' ? newest.key : null;
  useLayoutEffect(() => scroll.settle(ownSend), [messages, snapshot.receipts, scroll, ownSend]);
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
      clearReacts: (target, reactKey) => void reacts.tap(target, { reactKey: reactKey ?? null, op: 'clear' }),
      markReactionPlayed: (convId, seq, rev) => reacts.played(convId, seq, rev),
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
      <MemberNamesContext.Provider value={names}>
      <ReactStillUrl.Provider value={stillUrl}>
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
      </MemberNamesContext.Provider>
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

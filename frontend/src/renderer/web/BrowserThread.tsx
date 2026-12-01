import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { MAX_UPLOAD_BYTES } from '@shared/media';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserAction, BrowserUploadProgress } from '../features/chat/application/browser-chat';
import { FrameCatalogue } from '../features/chat/presentation/components/FramePicker';
import { ComposerView } from '../features/chat/presentation/components/thread/ComposerView';
import { LoadOlder } from '../features/chat/presentation/components/thread/LoadOlder';
import { MessageList } from '../features/chat/presentation/components/thread/MessageList';
import type { RowActions } from '../features/chat/presentation/components/thread/MessageRow';
import { ThreadHeader } from '../features/chat/presentation/components/thread/ThreadHeader';
import { useScrollAnchor } from '../features/chat/presentation/hooks/useScrollAnchor';
import { webMediaUrl } from '../features/chat/presentation/utils/attachment-display';
import { fromChatViewMessage, keepUnchanged, type ThreadMessage } from '../features/chat/presentation/utils/thread-message';
import { chatMessageFor } from '../features/chat/presentation/utils/ui-copy';

export interface ThreadControls {
  draft: string;
  setDraft(draft: string): void;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
  /** Queues a picked file with the draft as its caption. */
  sendFile(file: File): Promise<void>;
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
  /** "Load older" (G7), as on the desktop: shown while the chat may have older rows. */
  older?: { has: boolean; load(beforeShow: () => void): Promise<void> } | undefined;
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

export function BrowserThread({ snapshot, selected, conversation, busy, progress, controls, onBack, backUnread, older }: BrowserThreadProps) {
  const { title, kind, memberCount, presence } = conversation;
  const { draft, setDraft, act, sendFile } = controls;
  const input = useRef<HTMLInputElement>(null);
  // Why a pick was turned away before it reached the Worker; the Worker's own refusals show in the shell's alert.
  const [pickError, setPickError] = useState<string | null>(null);
  useEffect(() => setPickError(null), [selected]);
  // Rows are memoized on their message: an unchanged message keeps last snapshot's object, so a react re-renders one row.
  const shown = useRef<ReadonlyMap<string, ThreadMessage>>(new Map());
  const messages = useMemo(() => {
    const next = keepUnchanged(shown.current, snapshot.messages.filter((m) => m.convId === selected).map((m) => fromChatViewMessage(m, snapshot.user)));
    shown.current = new Map(next.map((m) => [m.key, m]));
    return next;
  }, [snapshot.messages, snapshot.user, selected]);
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
    react: (convId, seq, reactId, effect) => void latestAct.current({ type: 'react', convId, seq, reactId, ...(effect && { effect }) }),
    clearReacts: (convId, seq) => void latestAct.current({ type: 'clearReacts', convId, seq }),
    markReactionPlayed: (convId, seq, rev) => void latestAct.current({ type: 'markReactionPlayed', convId, seq, rev }),
    save: download,
    mediaUrl: webMediaUrl,
    saveLabel: 'Download',
    onMediaLoad: scroll.onMediaLoad,
  }), [scroll]);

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
      <FrameCatalogue.Provider value={snapshot.reacts}>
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
      </FrameCatalogue.Provider>
      <div className="chat-dock">
        {pickError && <p role="alert">{pickError}</p>}
        <input ref={input} type="file" hidden onChange={onPick} />
        <ComposerView draft={draft} onDraftChange={setDraft} onSend={() => void controls.send()} onAttach={() => input.current?.click()} busy={busy} />
      </div>
    </section>
  );
}

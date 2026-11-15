import type { FormEvent } from 'react';
import type { ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserAction } from '../features/chat/application/browser-chat';
import { ComposerView } from '../features/chat/presentation/components/thread/ComposerView';
import { MessageList } from '../features/chat/presentation/components/thread/MessageList';
import { ThreadHeader } from '../features/chat/presentation/components/thread/ThreadHeader';
import { fromChatViewMessage } from '../features/chat/presentation/utils/thread-message';

export interface ThreadControls {
  draft: string;
  setDraft(draft: string): void;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
}

interface BrowserThreadProps {
  snapshot: ChatViewSnapshot;
  selected: number;
  conversation: { title: string | null; kind: 'direct' | 'group' | null; memberCount: number | null; presence: boolean | undefined };
  busy: boolean;
  controls: ThreadControls;
  onBack(): void;
  /** Unread messages in the other conversations, badged on Back. */
  backUnread?: number | undefined;
}

export function BrowserThread({ snapshot, selected, conversation, busy, controls, onBack, backUnread }: BrowserThreadProps) {
  const { title, kind, memberCount, presence } = conversation;
  const { draft, setDraft, act, send } = controls;
  const messages = snapshot.messages.filter((m) => m.convId === selected).map((m) => fromChatViewMessage(m, snapshot.user));
  return (
    <section className="chat-conv" aria-label="Conversation">
      <ThreadHeader convId={selected} title={title} kind={kind} memberCount={memberCount} presence={presence} onBack={onBack} backUnread={backUnread} />
      <MessageList
        messages={messages}
        actions={{ retry: (clientMsgId) => void act({ type: 'retry', clientMsgId }) }}
        busy={busy}
        showSenders={kind !== 'direct'}
        emptyText="No messages yet. Say hello!"
      />
      <div className="chat-dock">
        <ComposerView draft={draft} onDraftChange={setDraft} onSend={() => void send()} busy={busy} />
      </div>
    </section>
  );
}

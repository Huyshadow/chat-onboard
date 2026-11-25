import type { OutboxAttachment, OutboxEntry } from '@shared/domain/chat-domain';
import type { ClientIdClock } from './client-id';
import { StorageFull } from './persistence';

export interface MessageSubmissionInput {
  requestKey: string;
  convId: number;
  body: string;
  attachment?: OutboxAttachment;
}

export interface MessageSubmissionDeps {
  clock: ClientIdClock;
  ids: { last: number; recent: Map<string, string> };
  recentLimit: number;
  /** `refused` is the engine's `queueSend` hook: it frees the request key before the store records the dropped entry. */
  queue(entry: Omit<OutboxEntry, 'state'>, refused: () => void): Promise<boolean>;
}

/** A text send: the page asked `newId` first and drew the bubble with that id, as Zalo PC builds the row before it draws. */
export interface MessageSendInput {
  clientMsgId: string;
  convId: number;
  body: string;
}

export interface MessageSubmission {
  /** Mints the id a text send is drawn and sent with. Nothing is saved until `send` names it. */
  newId(): string;
  /**
   * Sends a text under an id from `newId`; a retry with the same id answers with it, never a second message. An id this
   * process did not mint (it restarted after `newId`) is never put on the wire: the text goes under a new id, which the
   * answer names, and a retry with the old id answers with the new one.
   */
  send(input: MessageSendInput): Promise<{ clientMsgId: string }>;
  /** An attachment: the id is minted here, after the file was picked and read (Zalo uploads before it builds the row). */
  submit(input: MessageSubmissionInput): Promise<{ clientMsgId: string }>;
  observeServerTs(ts: number): void;
}

/** Signals that durable admission did not complete; adapters map this to their existing reply error. */
export class MessageSubmissionUnavailable extends Error {
  constructor() {
    super('The message could not be saved');
    this.name = 'MessageSubmissionUnavailable';
  }
}

export function createMessageSubmission(deps: MessageSubmissionDeps): MessageSubmission {
  const confirmed = new Set(deps.ids.recent.keys());
  const pending = new Map<string, Promise<{ clientMsgId: string }>>();
  // Ids handed out by `newId` and not yet sent. Memory only: one the page never sends (closed before Send, or the chat
  // process restarted) is a gap in the sequence, which the server does not mind.
  const reserved = new Set<string>();

  function enqueue(requestKey: string, clientMsgId: string, input: MessageSubmissionInput): Promise<{ clientMsgId: string }> {
    const current = pending.get(requestKey);
    if (current) return current;

    // A key still naming a dropped entry would load as already sent and turn a retry into a silent no-op.
    // A text send's key is its id: freed, the id goes back to the reserved ones so the page's retry can still use it.
    const release = () => {
      if (deps.ids.recent.get(requestKey) !== clientMsgId) return;
      deps.ids.recent.delete(requestKey);
      if (requestKey === clientMsgId) reserved.add(clientMsgId);
    };
    const work = (async () => {
      let saved: boolean;
      try {
        saved = await deps.queue({
          clientMsgId,
          convId: input.convId,
          body: input.body,
          ts: Number(clientMsgId),
          ...(input.attachment && { attachment: { ...input.attachment } }),
        }, release);
      } catch (error) {
        // The engine refused the entry outright (it has no room for it): the key is free for a fresh attempt.
        // Any other throw may leave the entry queued, so the key keeps its id and a retry reuses it.
        if (error instanceof StorageFull) release();
        throw error;
      }
      if (!saved) throw new MessageSubmissionUnavailable();
      confirmed.add(requestKey);
      return { clientMsgId };
    })();
    pending.set(requestKey, work);
    void work.finally(() => {
      if (pending.get(requestKey) === work) pending.delete(requestKey);
    }).catch(() => undefined);
    return work;
  }

  function remember(requestKey: string, clientMsgId: string) {
    deps.ids.recent.set(requestKey, clientMsgId);
    while (deps.ids.recent.size > deps.recentLimit) {
      const oldest = deps.ids.recent.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      deps.ids.recent.delete(oldest);
      confirmed.delete(oldest);
    }
  }

  function known(requestKey: string, input: MessageSubmissionInput): Promise<{ clientMsgId: string }> | undefined {
    const active = pending.get(requestKey);
    if (active) return active;
    const id = deps.ids.recent.get(requestKey);
    if (id === undefined) return undefined;
    if (confirmed.has(requestKey)) return Promise.resolve({ clientMsgId: id });
    return enqueue(requestKey, id, input);
  }

  return {
    newId() {
      const clientMsgId = deps.clock.next();
      deps.ids.last = Math.max(deps.ids.last, deps.clock.last);
      reserved.add(clientMsgId);
      while (reserved.size > deps.recentLimit) reserved.delete(reserved.values().next().value as string);
      return clientMsgId;
    },
    send(input) {
      // A text send is its own request key: the id the bubble was drawn with.
      const { clientMsgId } = input;
      const asSubmission = { requestKey: clientMsgId, convId: input.convId, body: input.body };
      const again = known(clientMsgId, asSubmission);
      if (again) return again;
      let id = clientMsgId;
      if (!reserved.delete(clientMsgId)) {
        // The clock may mint that id again for another message, which the server would answer with this one's ACK.
        id = deps.clock.next();
        deps.ids.last = Math.max(deps.ids.last, deps.clock.last);
      }
      remember(clientMsgId, id);
      return enqueue(clientMsgId, id, asSubmission);
    },
    submit(input) {
      const again = known(input.requestKey, input);
      if (again) return again;
      const clientMsgId = deps.clock.next();
      deps.ids.last = Math.max(deps.ids.last, deps.clock.last);
      remember(input.requestKey, clientMsgId);
      return enqueue(input.requestKey, clientMsgId, input);
    },
    observeServerTs(ts) {
      deps.clock.observe(ts);
    },
  };
}

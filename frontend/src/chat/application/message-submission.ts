import type { OutboxAttachment } from '@shared/domain/chat-domain';
import type { ClientIdClock } from './client-id';
import { StorageFull, type OutboxEntry } from './persistence';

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

export interface MessageSubmission {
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

  function enqueue(requestKey: string, clientMsgId: string, input: MessageSubmissionInput): Promise<{ clientMsgId: string }> {
    const current = pending.get(requestKey);
    if (current) return current;

    // A key still naming a dropped entry would load as already sent and turn a retry into a silent no-op.
    const release = () => { if (deps.ids.recent.get(requestKey) === clientMsgId) deps.ids.recent.delete(requestKey); };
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

  return {
    submit(input) {
      const active = pending.get(input.requestKey);
      if (active) return active;
      const known = deps.ids.recent.get(input.requestKey);
      if (known !== undefined) {
        if (confirmed.has(input.requestKey)) return Promise.resolve({ clientMsgId: known });
        return enqueue(input.requestKey, known, input);
      }

      const clientMsgId = deps.clock.next();
      deps.ids.last = Math.max(deps.ids.last, deps.clock.last);
      deps.ids.recent.set(input.requestKey, clientMsgId);
      while (deps.ids.recent.size > deps.recentLimit) {
        const oldest = deps.ids.recent.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        deps.ids.recent.delete(oldest);
        confirmed.delete(oldest);
      }
      return enqueue(input.requestKey, clientMsgId, input);
    },
    observeServerTs(ts) {
      deps.clock.observe(ts);
    },
  };
}

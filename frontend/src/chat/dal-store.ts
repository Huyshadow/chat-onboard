import type { Logger } from '../platform/logger';
import { dalAppendPage, dalLoad, dalSaveState, type ChatSnapshot, type ConvMeta, type OutboxEntry, type StoredMessage } from '../shared/ipc/dal';
import type { AnyChannel, ResultOf } from '../shared/ipc/contract';
import type { PortClient } from '../shared/ipc/port-client';
import { CHAT_PAGE, MAX_DAL_CONVS, RECENT_REQUESTS } from '../shared/limits';
import type { ConvState } from '../shared/chat-domain';

export interface ChatStore {
  convs: Map<number, ConvState>;
  outbox: Map<string, OutboxEntry>;
  /** Saved with the outbox: the last client id minted, and request key → client id for recent sends. */
  ids: { last: number; recent: Map<string, string> };
  appendMessage(message: StoredMessage): void;
  saveState(): Promise<boolean>;
  flush(): Promise<void>;
}

export class DalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DalError';
  }
}

type Persisted = Omit<ConvMeta, 'convId'>;

/**
 * The chat process keeps the conversations in memory and the DB process keeps them on disk. A page and
 * its cursor commit together there, so a cursor never claims a message that was not stored; a page the
 * DB refuses puts the conversation back where the DB last had it and SYNC refills from there.
 */
export async function openDalStore(dal: PortClient, log: Logger): Promise<ChatStore> {
  const loaded = await dal.call(dalLoad, undefined, crypto.randomUUID());
  if (!loaded.ok) throw new DalError(loaded.error.code, loaded.error.message);
  const snapshot = loaded.data;

  const convs = new Map<number, ConvState>();
  const persisted = new Map<number, Persisted>();
  for (const { convId, ...meta } of snapshot.convs) {
    convs.set(convId, { ...meta, above: new Set() });
    persisted.set(convId, meta);
  }
  const outbox = new Map(snapshot.outbox.map((e) => [e.clientMsgId, e]));
  const recent = new Map(snapshot.recentRequests);
  const held = [...outbox.keys(), ...recent.values()].map(Number).filter((n) => Number.isSafeInteger(n));
  const ids = { last: Math.max(snapshot.lastClientId, ...held), recent };

  let appends: Promise<void> = Promise.resolve();
  let saves: Promise<boolean> = Promise.resolve(true);
  let queued = new Map<number, StoredMessage[]>();

  function reset(convId: number) {
    const c = convs.get(convId);
    if (!c) return;
    c.cursor = persisted.get(convId)?.cursor ?? 0;
    c.above.clear();
  }

  async function send<C extends AnyChannel>(channel: C, payload: unknown): Promise<ResultOf<C>> {
    try {
      return await dal.call(channel, payload, crypto.randomUUID());
    } catch {
      return { ok: false, error: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding', retryable: true }, correlationId: '' } as ResultOf<C>;
    }
  }

  async function writeQueued() {
    const batch = queued;
    queued = new Map();
    const taken = new Map<number, Persisted>();
    for (const convId of batch.keys()) {
      const c = convs.get(convId) ?? { cursor: 0, lastSeq: 0, readSeq: 0 };
      taken.set(convId, { cursor: c.cursor, lastSeq: c.lastSeq, readSeq: c.readSeq });
    }
    for (const [convId, messages] of batch) {
      const state = taken.get(convId)!;
      for (let from = 0; from < messages.length; from += CHAT_PAGE) {
        const page = messages.slice(from, from + CHAT_PAGE);
        const last = from + CHAT_PAGE >= messages.length;
        const claim = last ? state : (persisted.get(convId) ?? { cursor: 0, lastSeq: 0, readSeq: 0 });
        const meta: ConvMeta = { convId, ...claim };
        const reply = await send(dalAppendPage, { convId, messages: page, meta });
        if (reply.ok) {
          persisted.set(convId, { cursor: meta.cursor, lastSeq: meta.lastSeq, readSeq: meta.readSeq });
          continue;
        }
        reset(convId);
        log.error('chat.append_failed', { convId, count: messages.length - from, code: reply.error.code });
        break;
      }
    }
  }

  function snapshotNow(): ChatSnapshot {
    // The DB refuses a snapshot past MAX_DAL_CONVS. The outbox and the id clock must land regardless of how many
    // conversations the server names, so the ones past the cap re-sync from the server next time instead.
    const all = [...convs];
    if (all.length > MAX_DAL_CONVS) log.warn('chat.convs_capped', { dropped: all.length - MAX_DAL_CONVS, cap: MAX_DAL_CONVS });
    return {
      convs: all.slice(0, MAX_DAL_CONVS).map(([convId, c]) => {
        const safe = queued.has(convId) ? (persisted.get(convId) ?? { cursor: 0, lastSeq: 0 }) : c;
        return { convId, cursor: safe.cursor, lastSeq: safe.lastSeq, readSeq: c.readSeq };
      }),
      outbox: [...outbox.values()],
      lastClientId: ids.last,
      recentRequests: [...ids.recent].slice(-RECENT_REQUESTS),
    };
  }

  return {
    convs,
    outbox,
    ids,
    appendMessage(message) {
      const batch = queued.get(message.convId);
      if (batch) {
        batch.push(message);
        return;
      }
      if (queued.size === 0) appends = appends.then(writeQueued);
      queued.set(message.convId, [message]);
    },
    saveState() {
      const save = async () => {
        await appends;
        const snapshot = snapshotNow();
        const reply = await send(dalSaveState, snapshot);
        if (reply.ok) {
          // The DB now holds these cursors too; a refused page later must not put a conversation back behind them.
          for (const { convId, ...meta } of snapshot.convs) persisted.set(convId, meta);
          return true;
        }
        log.error('chat.state_save_failed', { code: reply.error.code });
        return false;
      };
      saves = saves.then(save);
      return saves;
    },
    async flush() {
      await appends;
      await saves;
    },
  };
}

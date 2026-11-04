import { backoffDelay } from './backoff';
import { FrameType } from './frame';
import { SYNC_PAGE_SIZE, type InboundFrame, type WireMessage } from './protocol';
import type { OutboxEntry, StoredMessage } from '../shared/ipc/dal';

export interface ConvState {
  /** Highest seq such that 1..cursor are all stored or proven absent from the server's Log. Messages above a gap wait for SYNC. */
  cursor: number;
  lastSeq: number;
  readSeq: number;
  above: Set<number>;
}

export type SendStage = 'saved' | 'transmit' | 'acked' | 'retry' | 'failed';
export interface SendStageFields {
  convId: number;
  attempt?: number;
  seq?: number;
  code?: string;
}

export interface EngineDeps {
  user: string;
  send(type: FrameType, payload: unknown): void;
  /** Durable append of one message, queued in order; SYNC from the rebuilt cursor repairs a lost append. */
  persistMessage(message: StoredMessage): void;
  /** Persist outbox + per-conv read/last seqs (coalesced by the caller). A returned promise is awaited
   * before a newly queued message is transmitted, so it is on disk before it can reach the server. */
  persistState(): unknown;
  changed(convId: number): void;
  phase(phase: 'syncing' | 'online'): void;
  /** Called with the server's clock from live frames only: SYNC pages carry old timestamps. */
  observeServerTs?(ts: number): void;
  /** One call per step of a send, so a stuck message shows which step it is stuck in. */
  stage?(entry: OutboxEntry, stage: SendStage, fields: SendStageFields): void;
  /** The server's Log has no fromSeq..toSeq: the cursor moved past them. */
  skipped?(convId: number, fromSeq: number, toSeq: number): void;
  schedule?(fn: () => void, ms: number): () => void;
  random?: () => number;
}

export interface Engine {
  convs: Map<number, ConvState>;
  outbox: Map<string, OutboxEntry>;
  onConnected(): void;
  onDisconnected(): void;
  handle(...frame: InboundFrame): void;
  queueSend(entry: Omit<OutboxEntry, 'state'>): Promise<void>;
  /** Uploading entries hold their conversation's queue, so a caption-less text sent after a photo lands after it. */
  uploaded(clientMsgId: string, mediaId: string): void;
  uploadFailed(clientMsgId: string): void;
  /** Drops a failed message from the outbox. Nothing else may be discarded: it could already be on the server. */
  discard(clientMsgId: string): boolean;
  /** Puts a failed message back in its queue: an attachment with no media id uploads again, anything else resends. */
  retry(clientMsgId: string): boolean;
  markRead(convId: number): number;
}

function conv(convs: Map<number, ConvState>, id: number): ConvState {
  let c = convs.get(id);
  if (!c) {
    c = { cursor: 0, lastSeq: 0, readSeq: 0, above: new Set() };
    convs.set(id, c);
  }
  return c;
}

function advance(c: ConvState): void {
  while (c.above.delete(c.cursor + 1)) c.cursor += 1;
  for (const s of c.above) if (s <= c.cursor) c.above.delete(s);
  if (c.cursor > c.lastSeq) c.lastSeq = c.cursor;
}

export function createEngine(deps: EngineDeps, initial?: { convs?: Map<number, ConvState>; outbox?: Map<string, OutboxEntry> }): Engine {
  const convs = initial?.convs ?? new Map<number, ConvState>();
  const outbox = initial?.outbox ?? new Map<string, OutboxEntry>();
  const syncing = new Set<number>();
  // Per-key serial queue: the server orders by arrival, so if two of one conversation's messages
  // were in flight and the first got 'retry', the second would land first. One at a time per conv.
  const inFlight = new Map<number, string>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Set<() => void>();
  let catchUpAttempts = 0;
  let catchUpRetry: (() => void) | null = null;
  // READs this device owes the server (read here while offline), sent once caught up: during catch-up a
  // ref-less ERROR must mean a failed SYNC or INBOX, or restartCatchUp would restart on a refused READ.
  const owedReads = new Map<number, number>();
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  let connected = false;
  let online = false;

  function store(m: WireMessage | StoredMessage, convId: number, seq: number): boolean {
    const c = conv(convs, convId);
    if (seq <= c.cursor || c.above.has(seq)) return false;
    const message: StoredMessage =
      'conv_id' in m
        ? {
            convId,
            seq,
            serverMsgId: m.server_msg_id,
            sender: m.sender,
            body: m.body,
            ts: m.ts,
            ...(m.attachment && {
              attachment: { mediaId: m.attachment.media_id, name: m.attachment.name, size: m.attachment.size, mime: m.attachment.mime, sha256: m.attachment.sha256 },
            }),
          }
        : m;
    deps.persistMessage(message);
    c.above.add(seq);
    advance(c);
    return true;
  }

  function requestSync(convId: number): void {
    if (syncing.has(convId) || !connected) return;
    syncing.add(convId);
    if (online) {
      online = false;
      deps.phase('syncing');
    }
    deps.send(FrameType.Sync, { conv_id: convId, from_seq: conv(convs, convId).cursor });
  }

  function transmit(entry: OutboxEntry): void {
    // Only media_id and name are read on SEND; the server fills size/mime/sha256 from its own record.
    const attachment = entry.attachment?.mediaId ? { media_id: entry.attachment.mediaId, name: entry.attachment.name } : undefined;
    deps.stage?.(entry, 'transmit', { convId: entry.convId, attempt: retryAttempts.get(entry.clientMsgId) ?? 0 });
    deps.send(FrameType.Send, { conv_id: entry.convId, client_msg_id: entry.clientMsgId, body: entry.body, ...(attachment && { attachment }) });
  }

  function pump(convId: number): void {
    if (!online || inFlight.has(convId)) return;
    for (const entry of outbox.values()) {
      if (entry.convId !== convId || entry.state === 'failed') continue;
      if (entry.state === 'uploading') return;
      inFlight.set(convId, entry.clientMsgId);
      transmit(entry);
      return;
    }
  }

  function pumpAll(): void {
    for (const convId of new Set([...outbox.values()].map((e) => e.convId))) pump(convId);
  }

  function release(convId: number, clientMsgId: string): void {
    if (inFlight.get(convId) === clientMsgId) inFlight.delete(convId);
    retryAttempts.delete(clientMsgId);
    pump(convId);
  }

  function cancelRetries(): void {
    for (const cancel of retryTimers) cancel();
    retryTimers.clear();
    catchUpRetry = null;
  }

  function maybeOnline(): void {
    if (!connected || online || syncing.size > 0) return;
    online = true;
    catchUpAttempts = 0;
    if (catchUpRetry) {
      catchUpRetry();
      retryTimers.delete(catchUpRetry);
      catchUpRetry = null;
    }
    for (const [convId, upTo] of owedReads) deps.send(FrameType.Read, { conv_id: convId, up_to_seq: upTo });
    owedReads.clear();
    deps.phase('online');
    // Resend only once caught up: an ACKed resend must land after the history it follows.
    pumpAll();
  }

  // The CS only names the request (`ref`) for a failed SEND. A ref-less ERROR is a failed SYNC, INBOX
  // or READ; while catching up it must be one of the first two, and nothing else would ever finish
  // the catch-up, so start it over (INBOX re-derives which conversations still need a SYNC).
  function restartCatchUp(): void {
    if (catchUpRetry) return;
    const cancel = schedule(() => {
      retryTimers.delete(cancel);
      catchUpRetry = null;
      if (!connected || online) return;
      syncing.clear();
      deps.send(FrameType.Inbox, {});
    }, backoffDelay(catchUpAttempts++, deps.random));
    catchUpRetry = cancel;
    retryTimers.add(cancel);
  }

  function markOwnRead(c: ConvState, seq: number): void {
    if (seq > c.readSeq) c.readSeq = seq;
  }

  function needsSync(convId: number): boolean {
    const c = conv(convs, convId);
    return c.lastSeq > c.cursor;
  }

  return {
    convs,
    outbox,

    onConnected() {
      connected = true;
      online = false;
      syncing.clear();
      owedReads.clear();
      inFlight.clear();
      cancelRetries();
      deps.phase('syncing');
      deps.send(FrameType.Inbox, {});
    },

    onDisconnected() {
      connected = false;
      online = false;
      syncing.clear();
      inFlight.clear();
      cancelRetries();
    },

    handle(...[type, p]: InboundFrame) {
      switch (type) {
        case FrameType.InboxResult: {
          const items = p.items ?? [];
          for (const item of items) {
            const known = convs.get(item.conv_id);
            const c = conv(convs, item.conv_id);
            const { lastSeq, readSeq } = c;
            c.lastSeq = Math.max(c.lastSeq, item.last_seq);
            // Read here while offline: the READ was never sent, and nothing else would send it.
            if (c.readSeq > item.read_seq) owedReads.set(item.conv_id, c.readSeq);
            c.readSeq = Math.max(c.readSeq, item.read_seq);
            if (needsSync(item.conv_id)) requestSync(item.conv_id);
            // Every reconnect lists every conversation; announcing the unchanged ones made each page reload them all.
            if (!known || c.lastSeq !== lastSeq || c.readSeq !== readSeq) deps.changed(item.conv_id);
          }
          deps.persistState();
          maybeOnline();
          return;
        }
        case FrameType.SyncResult: {
          const r = p;
          const messages = r.messages ?? [];
          const c = conv(convs, r.conv_id);
          const before = c.cursor;
          let added = false;
          for (const m of messages) added = store(m, r.conv_id, m.seq) || added;
          // The server's Log is the truth, and a page answering the current cursor is the next slice of it in seq
          // order: a seq missing before or between its messages does not exist, and asking again would never end.
          const end = messages.at(-1)?.seq;
          if (end !== undefined && r.from_seq === before && end > c.cursor) {
            let expected = before + 1;
            let skippedAny = false;
            for (const m of messages) {
              if (m.seq > expected) {
                deps.skipped?.(r.conv_id, expected, m.seq - 1);
                skippedAny = true;
              }
              expected = Math.max(expected, m.seq + 1);
            }
            c.cursor = end;
            advance(c);
            added = true;
            if (skippedAny) deps.persistState();
          }
          syncing.delete(r.conv_id);
          // Ask again only after progress past what was asked for, so a server that never fills a gap ends the loop.
          const progressed = c.cursor > (r.from_seq ?? before);
          if (c.cursor > before) catchUpAttempts = 0;
          if (progressed && (messages.length === SYNC_PAGE_SIZE || needsSync(r.conv_id))) requestSync(r.conv_id);
          if (added) deps.changed(r.conv_id);
          maybeOnline();
          return;
        }
        case FrameType.Deliver: {
          const m = p;
          deps.observeServerTs?.(m.ts);
          if (store(m, m.conv_id, m.seq)) {
            const c = conv(convs, m.conv_id);
            if (m.seq > c.lastSeq) c.lastSeq = m.seq;
            // Sent from this user's other device: the server already counts it as read for us.
            if (m.sender === deps.user) markOwnRead(c, m.seq);
            if (needsSync(m.conv_id)) requestSync(m.conv_id);
            deps.changed(m.conv_id);
          }
          return;
        }
        case FrameType.Ack: {
          const a = p;
          deps.observeServerTs?.(a.ts);
          const entry = outbox.get(a.client_msg_id);
          if (!entry) return;
          outbox.delete(a.client_msg_id);
          deps.stage?.(entry, 'acked', { convId: entry.convId, seq: a.seq });
          const c = conv(convs, a.conv_id);
          if (a.seq > c.lastSeq) c.lastSeq = a.seq;
          const att = entry.attachment;
          const attachment = att?.mediaId && att.sha256 ? { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 } : undefined;
          store(
            { convId: a.conv_id, seq: a.seq, serverMsgId: a.server_msg_id, sender: deps.user, body: entry.body, ts: a.ts, ...(attachment && { attachment }), clientMsgId: entry.clientMsgId },
            a.conv_id,
            a.seq,
          );
          markOwnRead(c, a.seq);
          if (needsSync(a.conv_id)) requestSync(a.conv_id);
          deps.persistState();
          deps.changed(a.conv_id);
          release(a.conv_id, a.client_msg_id);
          return;
        }
        case FrameType.Error: {
          const e = p;
          if (!e.ref) {
            // A refusal that is final for one conversation (forbidden: removed from it while its inbox pointer
            // lived on) must not hold every other conversation offline: asking again can only get the same answer.
            if (e.conv_id !== undefined && e.code !== 'retry' && syncing.delete(e.conv_id)) {
              maybeOnline();
              return;
            }
            if (connected && !online) restartCatchUp();
            return;
          }
          const entry = outbox.get(e.ref);
          if (!entry) return;
          if (e.code === 'retry') {
            // Same head, same client_msg_id, after a jittered pause: dedupe makes the resend safe, and
            // the queue behind it keeps waiting so order holds.
            const attempt = retryAttempts.get(entry.clientMsgId) ?? 0;
            retryAttempts.set(entry.clientMsgId, attempt + 1);
            deps.stage?.(entry, 'retry', { convId: entry.convId, attempt: attempt + 1, code: e.code });
            const cancel = schedule(() => {
              retryTimers.delete(cancel);
              if (inFlight.get(entry.convId) !== entry.clientMsgId || !outbox.has(entry.clientMsgId)) return;
              // Mid-resync: give the head back to the queue, so the pump after catching up resends it.
              if (online) transmit(entry);
              else inFlight.delete(entry.convId);
            }, backoffDelay(attempt, deps.random));
            retryTimers.add(cancel);
            return;
          }
          entry.state = 'failed';
          deps.stage?.(entry, 'failed', { convId: entry.convId, code: e.code });
          deps.persistState();
          deps.changed(entry.convId);
          release(entry.convId, entry.clientMsgId);
          return;
        }
        default:
          return;
      }
    },

    async queueSend(e) {
      // The page may retry a send it saw time out; the id makes that a no-op instead of a duplicate.
      if (outbox.has(e.clientMsgId)) return;
      outbox.set(e.clientMsgId, { ...e, state: e.attachment && !e.attachment.mediaId ? 'uploading' : 'pending' });
      const saved = deps.persistState();
      deps.changed(e.convId);
      if (saved instanceof Promise) await saved;
      const entry = outbox.get(e.clientMsgId);
      if (entry) deps.stage?.(entry, 'saved', { convId: e.convId });
      pump(e.convId);
    },

    uploaded(clientMsgId, mediaId) {
      const entry = outbox.get(clientMsgId);
      if (!entry?.attachment || entry.state !== 'uploading') return;
      entry.attachment.mediaId = mediaId;
      entry.state = 'pending';
      deps.persistState();
      deps.changed(entry.convId);
      pump(entry.convId);
    },

    uploadFailed(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (!entry || entry.state !== 'uploading') return;
      entry.state = 'failed';
      deps.persistState();
      deps.changed(entry.convId);
      pump(entry.convId);
    },

    discard(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed') return false;
      outbox.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      return true;
    },

    retry(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed') return false;
      entry.state = entry.attachment && !entry.attachment.mediaId ? 'uploading' : 'pending';
      retryAttempts.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      pump(entry.convId);
      return true;
    },

    markRead(convId) {
      const c = conv(convs, convId);
      if (c.cursor > c.readSeq) {
        c.readSeq = c.cursor;
        if (connected) deps.send(FrameType.Read, { conv_id: convId, up_to_seq: c.cursor });
        deps.persistState();
        deps.changed(convId);
      }
      return c.readSeq;
    },
  };
}

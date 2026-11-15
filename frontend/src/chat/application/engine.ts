import { backoffDelay } from './backoff';
import type { ConvState, OutboxEntry, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatEngine, ChatEngineDeps, ChatEngineState } from './chat-engine';
import { StorageFull } from './persistence';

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

export function createChatEngine(deps: ChatEngineDeps, initial?: ChatEngineState): ChatEngine {
  const convs = new Map<number, ConvState>([...(initial?.convs ?? [])].map(([id, state]) => [id, { ...state, above: new Set(state.above) }]));
  const outbox = new Map<string, OutboxEntry>([...(initial?.outbox ?? [])].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }]));
  const syncing = new Set<number>();
  // Per-key serial queue: the server orders by arrival, so if two of one conversation's messages
  // were in flight and the first got 'retry', the second would land first. One at a time per conv.
  const inFlight = new Map<number, string>();
  // A transmitted head owns one rejection; backoff does not create another attempt.
  const awaitingSend = new Set<string>();
  const unsaved = new Set<string>();
  const hashSaves = new Map<string, { sha256: string; promise: Promise<boolean> }>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Set<() => void>();
  let catchUpAttempts = 0;
  let catchUpRetry: (() => void) | null = null;
  // READs made while offline are sent once caught up, keeping their rejections outside catch-up.
  const owedReads = new Map<number, number>();
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  let connected = false;
  let online = false;
  const isCurrent = () => deps.isCurrent?.() ?? true;

  function store(message: StoredMessage, convId: number, seq: number): boolean {
    const c = conv(convs, convId);
    if (seq <= c.cursor || c.above.has(seq)) return false;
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
    deps.send({ type: 'sync', convId, fromSeq: conv(convs, convId).cursor });
  }

  function transmit(entry: OutboxEntry): void {
    // The transport needs only the completed attachment identity and display name.
    const attachment = entry.attachment?.mediaId ? { mediaId: entry.attachment.mediaId, name: entry.attachment.name } : undefined;
    awaitingSend.add(entry.clientMsgId);
    deps.stage?.(entry, 'transmit', { convId: entry.convId, attempt: retryAttempts.get(entry.clientMsgId) ?? 0 });
    deps.send({ type: 'send', convId: entry.convId, clientMsgId: entry.clientMsgId, body: entry.body, ...(attachment && { attachment }) });
  }

  function pump(convId: number): void {
    if (!isCurrent() || !online || inFlight.has(convId)) return;
    for (const entry of outbox.values()) {
      if (entry.convId !== convId) continue;
      if (unsaved.has(entry.clientMsgId)) return;
      if (entry.state === 'failed') continue;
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
    awaitingSend.delete(clientMsgId);
    retryAttempts.delete(clientMsgId);
    pump(convId);
  }

  function cancelRetries(): void {
    for (const cancel of retryTimers) cancel();
    retryTimers.clear();
    awaitingSend.clear();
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
    for (const [convId, upTo] of owedReads) deps.send({ type: 'read', convId, upToSeq: upTo });
    owedReads.clear();
    deps.phase('online');
    // Resend only once caught up: an ACKed resend must land after the history it follows.
    pumpAll();
  }

  // Catch-up failures restart discovery; the application alone owns whether a rejection is relevant.
  function restartCatchUp(): void {
    if (catchUpRetry) return;
    const cancel = schedule(() => {
      if (!retryTimers.delete(cancel)) return;
      catchUpRetry = null;
      if (!connected || online) return;
      syncing.clear();
      deps.send({ type: 'inbox' });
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

  function persistAttachmentOutcome(entry: OutboxEntry, previous: OutboxEntry): boolean | Promise<boolean> {
    unsaved.add(entry.clientMsgId);
    const finish = (outcome: unknown) => {
      if (!isCurrent() || outbox.get(entry.clientMsgId) !== entry) return false;
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (failed) {
        // The coordinator retains this outcome and retries its durability write.
        entry.state = previous.state;
        entry.attachment = previous.attachment;
      }
      unsaved.delete(entry.clientMsgId);
      deps.changed(entry.convId);
      if (!failed) pump(entry.convId);
      return !failed;
    };
    try {
      const saved = deps.persistState();
      if (saved instanceof Promise) return saved.then(finish, () => finish(false));
      return finish(saved);
    } catch { return finish(false); }
  }

  return {
    get convs() { return new Map([...convs].map(([id, state]) => [id, { ...state, above: new Set(state.above) }])); },
    get outbox() { return new Map([...outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])); },
    snapshot() {
      return {
        convs: new Map([...convs].map(([id, state]) => [id, { ...state, above: new Set(state.above) }])),
        outbox: new Map([...outbox].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }])),
      };
    },

    onConnected() {
      connected = true;
      online = false;
      syncing.clear();
      owedReads.clear();
      inFlight.clear();
      cancelRetries();
      deps.phase('syncing');
      deps.send({ type: 'inbox' });
    },

    onDisconnected() {
      connected = false;
      online = false;
      syncing.clear();
      inFlight.clear();
      cancelRetries();
    },

    handle(event) {
      switch (event.type) {
        case 'inbox': {
          const p = event;
          const items = p.items;
          const changed: number[] = [];
          for (const item of items) {
            const known = convs.get(item.convId);
            const c = conv(convs, item.convId);
            const { lastSeq, readSeq } = c;
            c.lastSeq = Math.max(c.lastSeq, item.lastSeq);
            // Read here while offline: the READ was never sent, and nothing else would send it.
            if (c.readSeq > item.readSeq) owedReads.set(item.convId, c.readSeq);
            c.readSeq = Math.max(c.readSeq, item.readSeq);
            if (needsSync(item.convId)) requestSync(item.convId);
            // Every reconnect lists every conversation; announcing the unchanged ones made each page reload them all.
            if (!known || c.lastSeq !== lastSeq || c.readSeq !== readSeq) changed.push(item.convId);
          }
          deps.persistState();
          for (const convId of changed) deps.changed(convId);
          maybeOnline();
          return;
        }
        case 'history': {
          const r = event;
          const messages = r.messages;
          const c = conv(convs, r.convId);
          const before = c.cursor;
          let added = false;
          for (const m of messages) added = store(m, r.convId, m.seq) || added;
          // The server's Log is the truth, and a page answering the current cursor is the next slice of it in seq
          // order: a seq missing before or between its messages does not exist, and asking again would never end.
          const end = messages.at(-1)?.seq;
          if (end !== undefined && r.fromSeq === before && end > c.cursor) {
            let expected = before + 1;
            let skippedAny = false;
            for (const m of messages) {
              if (m.seq > expected) {
                deps.skipped?.(r.convId, expected, m.seq - 1);
                skippedAny = true;
              }
              expected = Math.max(expected, m.seq + 1);
            }
            c.cursor = end;
            advance(c);
            added = true;
            if (skippedAny) deps.persistState();
          }
          syncing.delete(r.convId);
          // Ask again only after progress past what was asked for, so a server that never fills a gap ends the loop.
          const progressed = c.cursor > (r.fromSeq ?? before);
          if (c.cursor > before) catchUpAttempts = 0;
          if (progressed && (messages.length === deps.historyPageSize || needsSync(r.convId))) requestSync(r.convId);
          if (added) deps.changed(r.convId);
          maybeOnline();
          return;
        }
        case 'message': {
          const m = event.message;
          deps.observeServerTs?.(m.ts);
          if (store(m, m.convId, m.seq)) {
            const c = conv(convs, m.convId);
            if (m.seq > c.lastSeq) c.lastSeq = m.seq;
            // Sent from this user's other device: the server already counts it as read for us.
            if (m.sender === deps.user) markOwnRead(c, m.seq);
            if (needsSync(m.convId)) requestSync(m.convId);
            deps.changed(m.convId);
          }
          return;
        }
        case 'accepted': {
          const a = event;
          deps.observeServerTs?.(a.ts);
          const entry = outbox.get(a.clientMsgId);
          if (!entry) return;
          outbox.delete(a.clientMsgId);
          deps.stage?.(entry, 'acked', { convId: entry.convId, seq: a.seq });
          const c = conv(convs, a.convId);
          if (a.seq > c.lastSeq) c.lastSeq = a.seq;
          const att = entry.attachment;
          const attachment = att?.mediaId && att.sha256 ? { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 } : undefined;
          store(
            { convId: a.convId, seq: a.seq, serverMsgId: a.serverMsgId, sender: deps.user, body: entry.body, ts: a.ts, ...(attachment && { attachment }), clientMsgId: entry.clientMsgId },
            a.convId,
            a.seq,
          );
          markOwnRead(c, a.seq);
          if (needsSync(a.convId)) requestSync(a.convId);
          deps.persistState();
          deps.changed(a.convId);
          release(a.convId, a.clientMsgId);
          return;
        }
        case 'catchUpRejected': {
          if (!connected || online || catchUpRetry) return;
          if (event.convId !== undefined && !syncing.has(event.convId)) return;
          // A terminal refusal for one syncing conversation must not hold the others offline.
          if (event.convId !== undefined && !event.retryable && syncing.delete(event.convId)) {
            maybeOnline();
            return;
          }
          if (connected && !online) restartCatchUp();
          return;
        }
        case 'sendRejected': {
          const e = event;
          const entry = outbox.get(e.clientMsgId);
          if (!entry || !connected || inFlight.get(entry.convId) !== e.clientMsgId || !awaitingSend.delete(e.clientMsgId)) return;
          if (e.retryable) {
            // Same head, same clientMsgId, after a jittered pause: dedupe makes the resend safe, and
            // the queue behind it keeps waiting so order holds.
            const attempt = retryAttempts.get(entry.clientMsgId) ?? 0;
            retryAttempts.set(entry.clientMsgId, attempt + 1);
            deps.stage?.(entry, 'retry', { convId: entry.convId, attempt: attempt + 1 });
            const cancel = schedule(() => {
              if (!retryTimers.delete(cancel)) return;
              if (inFlight.get(entry.convId) !== entry.clientMsgId || !outbox.has(entry.clientMsgId)) return;
              // Mid-resync: give the head back to the queue, so the pump after catching up resends it.
              if (online) transmit(entry);
              else inFlight.delete(entry.convId);
            }, backoffDelay(attempt, deps.random));
            retryTimers.add(cancel);
            return;
          }
          entry.state = 'failed';
          deps.stage?.(entry, 'failed', { convId: entry.convId });
          deps.persistState();
          deps.changed(entry.convId);
          release(entry.convId, entry.clientMsgId);
          return;
        }
        default:
          return;
      }
    },

    recoverCursor(convId, cursor) {
      const state = conv(convs, convId);
      state.cursor = cursor;
      state.above.clear();
      syncing.delete(convId);
      requestSync(convId);
    },

    async queueSend(e, refused) {
      if (!isCurrent()) return false;
      // The page may retry a send it saw time out; the id makes that a no-op instead of a duplicate.
      const existing = outbox.get(e.clientMsgId);
      if (existing && !unsaved.has(e.clientMsgId)) return true;
      if (!existing) {
        outbox.set(e.clientMsgId, { ...e, ...(e.attachment && { attachment: { ...e.attachment } }), state: e.attachment && !e.attachment.mediaId ? 'uploading' : 'pending' });
        unsaved.add(e.clientMsgId);
      }
      const saved = deps.persistState();
      deps.changed(e.convId);
      let outcome: unknown = saved;
      if (saved instanceof Promise) {
        try { outcome = await saved; } catch { return false; }
      }
      if (outcome !== null && typeof outcome === 'object' && 'quota' in outcome && outcome.quota === true && unsaved.has(e.clientMsgId)) {
        // No room for it (a browser refusing the file): never saved, so never sent. Take it back out, or every
        // later save would carry it and be refused too.
        outbox.delete(e.clientMsgId);
        unsaved.delete(e.clientMsgId);
        refused?.();
        deps.persistState();
        deps.changed(e.convId);
        throw new StorageFull();
      }
      if (outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false)) return false;
      if (!isCurrent()) return false;
      unsaved.delete(e.clientMsgId);
      const entry = outbox.get(e.clientMsgId);
      if (entry) deps.stage?.(entry, 'saved', { convId: e.convId });
      pump(e.convId);
      return true;
    },

    uploaded(clientMsgId, mediaId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry?.attachment || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, attachment: { ...entry.attachment } };
      entry.attachment.mediaId = mediaId;
      entry.state = 'pending';
      return persistAttachmentOutcome(entry, previous);
    },

    uploadFailed(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (!isCurrent() || !entry || entry.state !== 'uploading' || unsaved.has(clientMsgId)) return false;
      const previous = { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) };
      entry.state = 'failed';
      return persistAttachmentOutcome(entry, previous);
    },

    discard(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      outbox.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      return true;
    },

    retry(clientMsgId) {
      const entry = outbox.get(clientMsgId);
      if (entry?.state !== 'failed' || unsaved.has(clientMsgId)) return false;
      entry.state = entry.attachment && !entry.attachment.mediaId ? 'uploading' : 'pending';
      retryAttempts.delete(clientMsgId);
      deps.persistState();
      deps.changed(entry.convId);
      pump(entry.convId);
      return true;
    },

    async recordAttachmentHash(clientMsgId, sha256) {
      if (!isCurrent()) return false;
      const pending = hashSaves.get(clientMsgId);
      if (pending) return pending.sha256 === sha256 ? pending.promise : false;
      const entry = outbox.get(clientMsgId);
      const attachment = entry?.attachment;
      if (!entry || !attachment) return false;
      if (attachment.sha256) return attachment.sha256 === sha256;
      const promise = (async () => {
        let outcome: unknown;
        try { outcome = await deps.persistState({ clientMsgId, sha256 }); } catch { return false; }
        if (outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false)) return false;
        if (!isCurrent() || outbox.get(clientMsgId) !== entry || entry.attachment !== attachment || entry.state !== 'uploading') return false;
        attachment.sha256 = sha256;
        deps.changed(entry.convId);
        return true;
      })();
      hashSaves.set(clientMsgId, { sha256, promise });
      try { return await promise; } finally { hashSaves.delete(clientMsgId); }
    },


    markRead(convId) {
      const c = conv(convs, convId);
      if (c.cursor > c.readSeq) {
        c.readSeq = c.cursor;
        if (connected) deps.send({ type: 'read', convId, upToSeq: c.cursor });
        deps.persistState();
        deps.changed(convId);
      }
      return c.readSeq;
    },
  };
}

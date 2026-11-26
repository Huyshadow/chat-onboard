import { backoffDelay } from './backoff';
import type { ConvState, OutboxEntry, StoredMessage } from '@shared/domain/chat-domain';
import type { ChatEngine, ChatEngineDeps, ChatEngineState, PeerReceipts, Receipt } from './chat-engine';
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

/** Messages of one conversation in flight at once, unless the deps say otherwise. */
const WINDOW = 8;

/** DELIVERED goes out batched, like Zalo PC's receipt queue (`queue_delay`, 150 ms): a burst sends one per conversation. */
export const DELIVERED_BATCH_MS = 150;

export function createChatEngine(deps: ChatEngineDeps, initial?: ChatEngineState): ChatEngine {
  const convs = new Map<number, ConvState>([...(initial?.convs ?? [])].map(([id, state]) => [id, { ...state, above: new Set(state.above) }]));
  const outbox = new Map<string, OutboxEntry>([...(initial?.outbox ?? [])].map(([id, entry]) => [id, { ...entry, ...(entry.attachment && { attachment: { ...entry.attachment } }) }]));
  const syncing = new Set<number>();
  // Parallel send (spec step 3): a window of up to WINDOW messages per conversation is in flight at once, sent in
  // outbox order. Order is the server's: it commits a device's message only if its dev_seq is the previous one + 1
  // within its incarnation (inc), so B can never land before A. A refusal resends the window in order (go-back-N);
  // the server answers a duplicate with its first ACK.
  const inFlight = new Map<number, string[]>();
  const devSeqs = new Map<string, number>();
  const nextDevSeq = new Map<number, number>();
  // Per conversation: the server counts dev_seq per (user, device, inc, conv), so a renumbering touches only one.
  const incs = new Map<number, string>();
  let incDraws = 0;
  const resendTimers = new Map<number, () => void>();
  const window = Math.max(1, deps.sendWindow ?? WINDOW);
  // A transmitted head owns one rejection; backoff does not create another attempt.
  const awaitingSend = new Set<string>();
  // Saves still running. A text message is sent beside its save; an attachment waits for it (its upload resumes
  // from the saved file path, and takes far longer than the save anyway).
  const unsaved = new Set<string>();
  // Text messages whose outbox save failed (proposal cases 1 and 3): kept in memory and still sent, until a later
  // save that succeeds writes them (every save writes the whole outbox) or the ACK takes them out.
  const notSaved = new Set<string>();
  const hashSaves = new Map<string, { sha256: string; promise: Promise<boolean> }>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Set<() => void>();
  let catchUpAttempts = 0;
  let catchUpRetry: (() => void) | null = null;
  // READs made while offline are sent once caught up, keeping their rejections outside catch-up.
  const owedReads = new Map<number, number>();
  // Delivered (ZL-M4): conversations that got someone else's message since the last DELIVERED, and the cursor told.
  const owedDelivered = new Set<number>();
  const deliveredSent = new Map<number, number>();
  let deliveredTimer: (() => void) | null = null;
  // The others' receipts, in memory only. A conversation once shown is asked for them once per connection.
  const peers = new Map<number, PeerReceipts>();
  const receiptsWanted = new Set<number>();
  const receiptsAsked = new Set<number>();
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

  /** A new incarnation for a conversation: a random id, unique within this engine even when random repeats. */
  function newInc(convId: number): string {
    const draw = Math.floor((deps.random ?? Math.random)() * 2 ** 32).toString(36);
    const inc = `i${(++incDraws).toString(36)}${draw}`;
    incs.set(convId, inc);
    nextDevSeq.set(convId, 1);
    return inc;
  }

  function transmit(entry: OutboxEntry): void {
    // The transport needs only the completed attachment identity and display name.
    const attachment = entry.attachment?.mediaId ? { mediaId: entry.attachment.mediaId, name: entry.attachment.name } : undefined;
    awaitingSend.add(entry.clientMsgId);
    deps.stage?.(entry, 'transmit', { convId: entry.convId, attempt: retryAttempts.get(entry.clientMsgId) ?? 0 });
    const inc = incs.get(entry.convId) ?? newInc(entry.convId);
    deps.send({ type: 'send', convId: entry.convId, clientMsgId: entry.clientMsgId, body: entry.body, ...(attachment && { attachment }),
      devSeq: devSeqs.get(entry.clientMsgId)!, inc });
  }

  /**
   * Fills the conversation's window from the outbox, in order, without waiting for earlier ACKs or for the disk
   * (proposal, send flow: draw, save and SEND at once). An attachment not yet saved or still uploading holds
   * everything behind it, so order holds. A crash after a SEND whose save had not finished loses only the local
   * copy: the server has the message, and the next start's SYNC brings it back.
   */
  function pump(convId: number): void {
    if (!isCurrent() || !online || resendTimers.has(convId)) return;
    const pending = inFlight.get(convId) ?? [];
    inFlight.set(convId, pending);
    for (const entry of outbox.values()) {
      if (entry.convId !== convId || entry.state === 'failed' || pending.includes(entry.clientMsgId)) continue;
      if ((entry.attachment && unsaved.has(entry.clientMsgId)) || entry.state === 'uploading' || pending.length >= window) return;
      if (!devSeqs.has(entry.clientMsgId)) {
        if (!incs.has(convId)) newInc(convId);
        const n = nextDevSeq.get(convId) ?? 1;
        devSeqs.set(entry.clientMsgId, n);
        nextDevSeq.set(convId, n + 1);
      }
      pending.push(entry.clientMsgId);
      transmit(entry);
    }
  }

  /** Go-back-N: after one backoff, the whole window goes out again in order, with the same ids and numbers. */
  function resendWindow(convId: number, head: OutboxEntry, waitMs = 0): void {
    if (resendTimers.has(convId)) return;
    const attempt = retryAttempts.get(head.clientMsgId) ?? 0;
    retryAttempts.set(head.clientMsgId, attempt + 1);
    deps.stage?.(head, 'retry', { convId, attempt: attempt + 1 });
    const cancel = schedule(() => {
      resendTimers.delete(convId);
      if (!retryTimers.delete(cancel)) return;
      const window = inFlight.get(convId) ?? [];
      // Mid-resync: give the window back to the queue, so the pump after catching up resends it in order.
      if (!online) {
        inFlight.delete(convId);
        return;
      }
      for (const id of window) {
        const entry = outbox.get(id);
        if (entry) transmit(entry);
      }
      pump(convId);
    }, Math.max(backoffDelay(attempt, deps.random), waitMs));
    resendTimers.set(convId, cancel);
    retryTimers.add(cancel);
  }

  function pumpAll(): void {
    for (const convId of new Set([...outbox.values()].map((e) => e.convId))) pump(convId);
  }

  function release(convId: number, clientMsgId: string): void {
    const window = inFlight.get(convId);
    const at = window?.indexOf(clientMsgId) ?? -1;
    if (window && at >= 0) window.splice(at, 1);
    devSeqs.delete(clientMsgId);
    awaitingSend.delete(clientMsgId);
    retryAttempts.delete(clientMsgId);
    pump(convId);
  }

  function cancelRetries(): void {
    for (const cancel of retryTimers) cancel();
    retryTimers.clear();
    resendTimers.clear();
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
    if (owedDelivered.size > 0 && !deliveredTimer) deliveredTimer = schedule(flushDelivered, DELIVERED_BATCH_MS);
    for (const convId of receiptsWanted) askReceipts(convId);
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

  function flushDelivered(): void {
    deliveredTimer = null;
    if (!connected || !online) return;
    for (const convId of owedDelivered) {
      // Up to the cursor, not the newest seq: DELIVERED is a cursor, and a gap below it is not on this device yet.
      const upTo = conv(convs, convId).cursor;
      if (upTo > (deliveredSent.get(convId) ?? 0)) {
        deliveredSent.set(convId, upTo);
        deps.send({ type: 'delivered', convId, upToSeq: upTo });
      }
    }
    owedDelivered.clear();
  }

  function oweDelivered(convId: number): void {
    owedDelivered.add(convId);
    if (online && !deliveredTimer) deliveredTimer = schedule(flushDelivered, DELIVERED_BATCH_MS);
  }

  /** A SYNC from the cursor: its last page carries the snapshot. Mid-catch-up the conversation's own SYNC brings it. */
  function askReceipts(convId: number): void {
    if (!connected || !online || syncing.has(convId) || receiptsAsked.has(convId)) return;
    receiptsAsked.add(convId);
    deps.send({ type: 'sync', convId, fromSeq: conv(convs, convId).cursor });
  }

  /** A read implies delivered; cursors only move forward, so a stale receipt never undoes a newer one. */
  function takeReceipt(convId: number, r: Receipt): boolean {
    if (r.user === deps.user) return false;
    const p = peers.get(convId) ?? { deliveredSeq: 0, readSeq: 0 };
    const next = { deliveredSeq: Math.max(p.deliveredSeq, r.deliveredSeq, r.readSeq), readSeq: Math.max(p.readSeq, r.readSeq) };
    if (next.deliveredSeq === p.deliveredSeq && next.readSeq === p.readSeq && peers.has(convId)) return false;
    peers.set(convId, next);
    return true;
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
      // Owed DELIVEREDs wait for the next catch-up; receipts missed while away are asked for again.
      deliveredTimer?.();
      deliveredTimer = null;
      receiptsAsked.clear();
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
          let fromOthers = false;
          for (const m of messages) {
            const stored = store(m, r.convId, m.serverId);
            added = stored || added;
            if (stored && m.sender !== deps.user) fromOthers = true;
          }
          // The last page of a SYNC carries the others' receipts: what this device missed while away. The server
          // leaves out members with nothing delivered yet, so an answer to an ask without any means nobody has it yet.
          // Only a page from the cursor answers the ask: a react reload (RC-30) also asks for pages, from seq 0.
          for (const receipt of r.receipts ?? []) if (takeReceipt(r.convId, receipt)) added = true;
          if (!peers.has(r.convId) && receiptsAsked.has(r.convId) && r.fromSeq === before) {
            peers.set(r.convId, { deliveredSeq: 0, readSeq: 0 });
            added = true;
          }
          // The server's Log is the truth, and a page answering the current cursor is the next slice of it in seq
          // order: a seq missing before or between its messages does not exist, and asking again would never end.
          const end = messages.at(-1)?.serverId;
          if (end !== undefined && r.fromSeq === before && end > c.cursor) {
            let expected = before + 1;
            let skippedAny = false;
            for (const m of messages) {
              if (m.serverId > expected) {
                deps.skipped?.(r.convId, expected, m.serverId - 1);
                skippedAny = true;
              }
              expected = Math.max(expected, m.serverId + 1);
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
          if (fromOthers) oweDelivered(r.convId);
          if (added) deps.changed(r.convId);
          maybeOnline();
          return;
        }
        case 'receipt': {
          if (takeReceipt(event.convId, event)) deps.changed(event.convId);
          return;
        }
        case 'message': {
          const m = event.message;
          deps.observeServerTs?.(m.ts);
          if (store(m, m.convId, m.serverId)) {
            const c = conv(convs, m.convId);
            if (m.serverId > c.lastSeq) c.lastSeq = m.serverId;
            // Sent from this user's other device: the server already counts it as read for us.
            if (m.sender === deps.user) markOwnRead(c, m.serverId);
            else oweDelivered(m.convId);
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
          notSaved.delete(a.clientMsgId);
          deps.stage?.(entry, 'acked', { convId: entry.convId, seq: a.seq });
          const c = conv(convs, a.convId);
          if (a.seq > c.lastSeq) c.lastSeq = a.seq;
          const att = entry.attachment;
          const attachment = att?.mediaId && att.sha256 ? { mediaId: att.mediaId, name: att.name, size: att.size, mime: att.mime, sha256: att.sha256 } : undefined;
          store(
            { convId: a.convId, serverId: a.seq, serverMsgId: a.serverMsgId, sender: deps.user, body: entry.body, ts: a.ts, ...(attachment && { attachment }), clientMsgId: entry.clientMsgId },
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
          if (!entry || !connected || !inFlight.get(entry.convId)?.includes(e.clientMsgId) || !awaitingSend.delete(e.clientMsgId)) return;
          if (e.retryable) {
            // The same window, same ids and numbers, after a jittered pause: dedupe makes the resend safe, and
            // dev_seq keeps the order (a later one that arrives first is refused with out_of_order, not committed).
            resendWindow(entry.convId, entry, e.retryAfterMs);
            return;
          }
          entry.state = 'failed';
          deps.stage?.(entry, 'failed', { convId: entry.convId });
          deps.persistState();
          deps.changed(entry.convId);
          // Its number can never commit, so whatever followed it would wait on a gap for ever: renumber the rest of
          // the window under a new incarnation and send it again, in order.
          const rest = (inFlight.get(entry.convId) ?? []).filter((id) => id !== entry.clientMsgId);
          inFlight.delete(entry.convId);
          for (const id of rest) devSeqs.delete(id);
          devSeqs.delete(entry.clientMsgId);
          newInc(entry.convId);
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
      // This save writes the whole outbox, so it also covers rows an earlier save lost.
      const covers = [...notSaved];
      const saved = deps.persistState();
      deps.changed(e.convId);
      if (!e.attachment) pump(e.convId);
      let outcome: unknown = saved;
      if (saved instanceof Promise) {
        try { outcome = await saved; } catch { outcome = false; }
      }
      if (e.attachment && outcome !== null && typeof outcome === 'object' && 'quota' in outcome && outcome.quota === true && unsaved.has(e.clientMsgId)) {
        // No room for the file (a browser refusing it): an attachment waits for its save, so it was never sent. Take
        // it back out, or every later save would carry it and be refused too. A text message is already out and
        // takes the not-saved path below.
        outbox.delete(e.clientMsgId);
        unsaved.delete(e.clientMsgId);
        refused?.();
        deps.persistState();
        deps.changed(e.convId);
        throw new StorageFull();
      }
      const failed = outcome === false || (outcome !== null && typeof outcome === 'object' && 'ok' in outcome && outcome.ok === false);
      if (!isCurrent()) return false;
      unsaved.delete(e.clientMsgId);
      const entry = outbox.get(e.clientMsgId);
      if (failed) {
        if (e.attachment) return false;
        // Cases 1 and 3: the SEND is out (or goes out after catch-up); the row lives in memory until then.
        if (entry) {
          notSaved.add(e.clientMsgId);
          deps.changed(e.convId);
        }
        return true;
      }
      for (const id of covers) notSaved.delete(id);
      if (notSaved.delete(e.clientMsgId)) deps.changed(e.convId);
      // Sent beside its save (proposal cases 1-3): its ACK may have come first and taken it out of the outbox.
      deps.stage?.(entry ?? { ...e, state: 'pending' }, 'saved', { convId: e.convId });
      pump(e.convId);
      return true;
    },

    notSaved: (clientMsgId) => notSaved.has(clientMsgId),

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
      notSaved.delete(clientMsgId);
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

    receipts(convId) {
      receiptsWanted.add(convId);
      askReceipts(convId);
      const p = peers.get(convId);
      return p ? { ...p } : null;
    },
  };
}

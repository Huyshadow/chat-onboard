import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { encodeFrame, FrameDecoder, FrameType } from '../../src/chat/adapters/server/frame';
import { messageFromWire, updateFromWire } from '../../src/chat/adapters/server/engine';
import type { DifferencePort } from '../../src/chat/application/chat-engine';
import type { HistoryPageIn } from '../../src/chat/application/history-sync';
import { PROTOCOL_VERSION, type AckItem, type WireUpdate } from '../../src/chat/adapters/server/protocol';
import { BATCH_MAX } from '../../src/shared/limits';
import { listen } from './listen';
import { noisePng } from './noise-png';
import { sendItemsOf, type SendItem } from './send-batch';

/**
 * A tiny stand-in for backend's CS at protocol v6: HELLO → HELLO_OK, SEND_BATCH → ACK_BATCH with the sender's pts, and pushes as
 * MSG_BATCH. Catch-up is getDifference, which the real client calls over HTTP; here `difference` answers it in process
 * from the same update log. The fake dedupes by sender, device, and client_msg_id,
 * and `failNext` can refuse one batch with a retryable failure.
 *
 * Simplifications: one update log shared by every user (all of them are members of every conversation), and pts 0
 * gets the log from the start instead of a too_far snapshot unless `tooFar` is set.
 *
 * `http`: the core's public HTTP API as the real clients call it, on its own loopback port: GET /difference and
 * GET /history from the same log, every other path proxied to `media` when given. HELLO_OK.media then names this
 * port, as the real CS names the core. Test-only hooks (`dropNextBatch`, `offline`) stand in for a lossy network.
 *
 * Receipts as the core keeps them (v7, core/application/chat/receipts.go): DELIVERED ({items: [{conv_id, up_to}]}, no
 * reply) and READ ({conv_id, up_to}) max-merge the sender's two cursors per conversation, clamped to the conversation's
 * last seq, and a READ moves both. A READ that moved is also a `read` update in the reader's own log: the reading socket
 * gets READ_ACK {conv_id, up_to, pts, pts_count} (pts 0: nothing moved), the reader's other sockets the update (with
 * `fanout`); the shared log lets other users see it only as an empty read (up_to 0). When a cursor moves, a RECEIPT
 * {conv_id, user, delivered_id, read_id, read_at} goes to every socket of the
 * senders of the newly covered messages (lo, hi], never the reader (with `fanout`, which is what relays to peers).
 * GET /difference carries the other members' cursors in the conversations its updates touch, GET /history's first
 * page (no `before`) those of its conversation; a too_far snapshot carries none, as in difference.go.
 *
 * v10: REACT {conv, ops} is answered with REACT_ACK_BATCH {conv, ids, status, msgs, rejected?}; with `fanout` the other sockets get a
 * REACT_SIGNAL. Reactions are not in the log and REACT_READ is gone; POST /reacts/pull answers the counts by rev. The react catalogue answers over HTTP as the core
 * does (GET /reacts, GET /reacts/{key}, POST /reacts/custom with per-owner sha256 dedupe and `replaces_key`, DELETE /reacts/{key});
 * a custom react's still is a PNG the fake serves itself at `/media/<still id>`, `stillDelayMs` slows it so a spec can see the placeholder.
 */
type WireAttachment = { media_id: string; name: string; size: number; mime: string; sha256: string };
/** ts: the message's server time (epoch ms); without it ts = seq. */
type FakeMessage = { seq: number; body: string; id?: string; sender?: string; senderDevice?: string; ts?: number; attachment?: WireAttachment };

/** One op's verdict as the fake keeps it for a resend: the same ids get the message's current state again. */
type ReactVerdict = { rejected?: { client_react_id: string; code: string } };

/** media: the HELLO_OK media URL. record: the media service's own record, which a SEND's attachment is filled from (ZL-M3 decision 9).
 * clock: the server's time for live ACK/MSG_BATCH ts, as backend stamps them (epoch ms); without it ts = seq. */
export function fakeServer(
  node: string,
  history: Map<number, FakeMessage[]>,
  opts: {
    createServer?(handler: (socket: net.Socket) => void): net.Server;
    media?: string;
    record?(mediaId: string): { size: number; mime: string; sha256: string } | null;
    onAttachment?(mediaId: string): void;
    clock?(): number;
    fanout?: boolean;
    http?: boolean;
    /** The HTTP API's port (a restarted fake keeps the one the web bridge was given). */
    httpPort?: number;
    /** pts 0 (a new device) or a pts ahead of the log gets the too_far snapshot, as the real server (spec F5, F6).
     * Default: on with `http` (the real client path), off without it. */
    tooFar?: boolean;
    /** v1/2: the CS's per-device send limit in messages (TakeN: all or none), as `chat cs --send-rate`. Over it, the whole
     * batch is answered ACK_BATCH rate_limited with retry_after_ms and nothing is written. */
    sendRate?: { perSec: number; burst: number };
  } = {},
) {
  const liveTs = (seq: number) => (opts.clock ? opts.clock() : seq);
  const failNext = new Set<'difference' | 'send' | 'react'>();
  const sockets = new Set<net.Socket>();
  /** Every frame a client sent. `user`: who the socket said it was in HELLO (absent for the HELLO itself); `asks`: how many
   * GET /difference calls that user had made by then, so a test can order a frame against the user's getDifference. */
  const received: { type: number; payload: Record<string, unknown>; user?: string; device?: string; asks?: number }[] = [];
  const asked: number[] = [];
  const historyAsked: [number, number | undefined][] = [];
  /** GET /difference over HTTP, by who asked (X-Chat-User / X-Chat-Device) and from which pts. */
  const httpAsked: { user: string; device: string; pts: number; more: boolean; tooFar: boolean }[] = [];
  // Test hooks: the users whose next MSG_BATCH is lost, and the users whose connections are refused.
  const dropFor = new Map<string, number>();
  const offlineUsers = new Set<string>();
  // Test hook: users whose ACK_BATCH is lost after the batch is written (a crash or a dead socket before the ACK).
  const swallowFor = new Set<string>();
  // Per device: the send limiter's bucket (tokens, last refill).
  const buckets = new Map<string, { tokens: number; at: number }>();
  let rateLimited = 0;
  const takeN = (key: string, n: number): number => {
    const rate = opts.sendRate!;
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: rate.burst, at: now };
    b.tokens = Math.min(rate.burst, b.tokens + ((now - b.at) / 1000) * rate.perSec);
    b.at = now;
    buckets.set(key, b);
    // A batch bigger than the burst passes a full bucket and leaves debt, as the CS's Bucket.TakeN.
    if (b.tokens >= Math.min(n, rate.burst)) {
      b.tokens -= n;
      return 0;
    }
    return Math.ceil(((Math.min(n, rate.burst) - b.tokens) / rate.perSec) * 1000);
  };
  const who = new Map<net.Socket, { user: string; device: string }>();
  let httpBase: string | null = null;
  // Reactions: each message's counts per user and react with its rev, the verdicts by (user, device, client_react_id),
  // and the recalled messages.
  // `at`: when each (user, react) pair was last added, for the pull's `who` and `latest_on_mine`; `changedAt`: when the set last changed (a delta's `since`).
  type ReactSet = { rev: number; counts: Map<string, Map<string, number>>; at: Map<string, number>; changedAt: number };
  const reactSets = new Map<string, ReactSet>();
  const reactVerdicts = new Map<string, ReactVerdict>();
  const recalled = new Set<string>();
  /** POST /reacts/pull as the core answers it (spec §3): by rev for the named messages, a delta for `since`, a snapshot for mode `snapshot`. */
  type PullBody = { queue?: string; mode?: string; chats: { conv: number; active?: boolean; since?: string; max?: number; msgs?: { msg: number; rev: number }[] }[] };
  const reactPulls: { user: string; device: string; body: PullBody }[] = [];
  const pullState = (user: string, conv: number, msg: number) => {
    const set = reactSets.get(`${conv}/${msg}`);
    if (!set) return null;
    const counts: Record<string, number> = {};
    for (const byKey of set.counts.values()) for (const [k, n] of byKey) counts[k] = (counts[k] ?? 0) + n;
    const author = (history.get(conv) ?? []).find((m) => m.seq === msg)?.sender ?? 'alice';
    // `who` (every reaction with its time) only on my own messages.
    const who = author === user
      ? [...set.at].flatMap(([key, at]) => {
          const [u, emoji] = key.split('\0') as [string, string];
          return (set.counts.get(u)?.has(emoji) ? [{ user: u, emoji, reacted_at: new Date(at).toISOString() }] : []);
        })
      : undefined;
    return { author, state: { msg, rev: set.rev, counts, mine: [...(set.counts.get(user)?.keys() ?? [])].sort(), ...(who && { who }) }, at: Math.max(0, ...[...set.at.values()]) };
  };
  const pullAnswer = (user: string, body: PullBody) => ({
    status: 'OK',
    synced_at: new Date().toISOString(),
    chats: body.chats.map((c) => {
      const known = new Map((c.msgs ?? []).map((m) => [m.msg, m.rev]));
      const since = c.since ? Date.parse(c.since) : null;
      const candidates = body.mode === 'snapshot'
        ? (history.get(c.conv) ?? []).map((m) => m.seq).slice(-(c.max ?? 200))
        : [...new Set([...known.keys(), ...[...reactSets].filter(([k, s]) => k.startsWith(`${c.conv}/`) && since !== null && s.changedAt >= since).map(([k]) => Number(k.split('/')[1]))])];
      const found = candidates.flatMap((msg) => { const p = pullState(user, c.conv, msg); return p && p.state.rev > (known.get(msg) ?? 0) ? [p] : []; });
      const mineNewest = found.filter((p) => p.author === user).flatMap((p) => (p.state.who ?? []).filter((w) => w.user !== user)).sort((a, b) => (a.reacted_at < b.reacted_at ? 1 : -1))[0];
      return { conv: c.conv, msgs: found.map((p) => p.state), ...(mineNewest && { latest_on_mine: { msg: found.find((p) => p.state.who?.includes(mineNewest))!.state.msg, ...mineNewest } }) };
    }),
  });
  const reactRows = (set: ReactSet) =>
    [...set.counts].flatMap(([user_id, byKey]) => [...byKey].map(([react_key, count]) => ({ user_id, react_key, count: String(count) })));
  const wire = (conv: number, m: FakeMessage, ts = m.ts ?? m.seq) => ({
    conv_id: conv, server_id: m.seq, server_msg_id: `s${m.seq}`, sender: m.sender ?? 'alice', body: m.body, ts,
    ...(m.senderDevice && { sender_device: m.senderDevice }),
    ...(m.id && { client_msg_id: m.id }),
    ...(m.attachment && { attachment: m.attachment }),
    ...(reactSets.has(`${conv}/${m.seq}`) && {
      reactions: reactRows(reactSets.get(`${conv}/${m.seq}`)!), reaction_revision: String(reactSets.get(`${conv}/${m.seq}`)!.rev),
    }),
  });
  // The update log: the preloaded history first (by conversation, then seq), then every new message.
  const log: WireUpdate[] = [];
  const append = (conv: number, message: ReturnType<typeof wire>) => {
    const update = { pts: log.length + 1, pts_count: 1, kind: 'message', conv_id: conv, server_id: message.server_id, message };
    log.push(update);
    return update;
  };
  for (const [conv, ms] of [...history].sort(([a], [b]) => a - b)) for (const m of ms) append(conv, wire(conv, m));

  // Receipt cursors by conversation, then user: max-merges, like the core's Redis cursors.
  type Cursor = { delivered: number; read: number; readAt: number };
  const cursors = new Map<number, Map<string, Cursor>>();
  const receiptWire = (conv: number, user: string, c: Cursor) => ({ conv_id: conv, user, delivered_id: c.delivered, read_id: c.read, read_at: c.readAt });
  // Whose log a `read` update belongs to: the log is shared, so everyone else sees it emptied.
  const readOwner = new Map<number, string>();
  const forUser = (u: WireUpdate, user: string): WireUpdate => {
    // A `react_read` is only the reader's: everyone else's copy is an empty read (the log is shared, so its pts must stay).
    if (u.kind === 'react_read' && user && readOwner.get(u.pts) !== user) {
      return { pts: u.pts, pts_count: u.pts_count, kind: 'read', conv_id: u.conv_id, read: { up_to: 0, read_at: 0 } };
    }
    return u.kind === 'read' && user && readOwner.get(u.pts) !== user ? { ...u, read: { up_to: 0, read_at: 0 } } : u;
  };
  /** The other members' cursors in convs (receiptsOf in difference.go), without the caller's own. */
  const receiptsOf = (convs: Iterable<number>, caller: string) =>
    [...new Set(convs)].sort((a, b) => a - b).flatMap((conv) =>
      [...(cursors.get(conv) ?? [])].filter(([u]) => u !== caller).map(([u, c]) => receiptWire(conv, u, c)));
  /** ReceiptService.moveReceipts: moves user's cursors and, if either moved, tells the senders of (lo, hi]. */
  const moveCursor = (user: string, conv: number, upTo: number, read: boolean): { readMoved: boolean; read: number } => {
    const none = { readMoved: false, read: 0 };
    if (!Number.isInteger(conv) || !Number.isInteger(upTo)) return none;
    const list = history.get(conv) ?? [];
    const last = list.reduce((top, m) => Math.max(top, m.seq), 0);
    upTo = Math.min(upTo, last);
    const byUser = cursors.get(conv) ?? new Map<string, Cursor>();
    cursors.set(conv, byUser);
    const from = byUser.get(user) ?? { delivered: 0, read: 0, readAt: 0 };
    const readMoved = read && upTo > from.read;
    const to = { delivered: Math.max(from.delivered, upTo), read: read ? Math.max(from.read, upTo) : from.read, readAt: readMoved ? (opts.clock ? opts.clock() : Date.now()) : from.readAt };
    byUser.set(user, to);
    let lo = Infinity;
    let hi = 0;
    if (to.delivered > from.delivered) { lo = from.delivered; hi = to.delivered; }
    if (to.read > from.read) { lo = Math.min(lo, from.read); hi = Math.max(hi, to.read); }
    const moved = { readMoved, read: to.read };
    if (hi === 0 || !opts.fanout) return moved;
    const senders = new Set(list.filter((m) => m.seq > lo && m.seq <= hi).map((m) => m.sender ?? 'alice'));
    senders.delete(user);
    if (senders.size === 0) return moved;
    const frame = encodeFrame(FrameType.Receipt, receiptWire(conv, user, to));
    for (const [s, w] of who) if (senders.has(w.user)) s.write(frame);
    return moved;
  };

  /** GET /history: up to 50 below `before` (the newest when omitted), oldest first. */
  const historyPage = (conv: number, before?: number): HistoryPageIn => {
    historyAsked.push([conv, before]);
    const rows = [...(history.get(conv) ?? [])].sort((a, b) => a.seq - b.seq).filter((m) => before === undefined || m.seq < before).slice(-50);
    return { messages: rows.map((m) => messageFromWire(wire(conv, m), conv)), receipts: [] };
  };

  /** One getDifference page in the wire shape (GET /difference). */
  const differencePage = (pts: number, caller = '') => {
    if ((opts.tooFar ?? opts.http === true) && (pts === 0 || pts > log.length)) {
      const convs = [...history].map(([conv, ms]) => {
        const head = ms.reduce<FakeMessage | undefined>((top, m) => (top && top.seq >= m.seq ? top : m), undefined);
        // last_ts: the head's server time, as the core sends it (ts = seq when the fixture gives none).
        return { conv_id: conv, last_server_id: head?.seq ?? 0, read_id: 0, last_ts: head ? (head.ts ?? head.seq) : 0 };
      });
      return { updates: [], pts: log.length, more: false, too_far: { pts: log.length, convs }, receipts: [] };
    }
    const updates = log.filter((u) => u.pts > pts).slice(0, 1000).map((u) => forUser(u, caller));
    const last = updates.at(-1)?.pts;
    const receipts = caller ? receiptsOf(updates.map((u) => u.conv_id), caller) : [];
    return { updates, pts: last ?? Math.max(pts, log.length), more: last !== undefined && last < log.length, receipts };
  };

  /** Writes a MSG_BATCH to a socket unless a test hook drops it. */
  const pushTo = (sock: net.Socket, frame: Uint8Array) => {
    const user = who.get(sock)?.user;
    const drops = user === undefined ? 0 : dropFor.get(user) ?? 0;
    if (user !== undefined && drops > 0) {
      dropFor.set(user, drops - 1);
      return;
    }
    sock.write(frame);
  };

  const proxy = (req: http.IncomingMessage, res: http.ServerResponse, base: string) => {
    const upstream = http.request(`${base}${req.url}`, { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    // A caller that gives up (an aborted chunk PUT on reload) aborts the upstream call too, as a direct one would.
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  };

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  // The react catalogue: custom reacts by key, one global rev counter (a create or a replace or a delete bumps it).
  interface FakeReact { key: string; id: string; name: string; owner: string; rev: number; deleted: boolean; renderer: string; media: string; still: string; sha256: string; changedAt: number }
  const reacts = new Map<string, FakeReact>();
  let reactsRev = 0;
  const stillGets: { user: string; id: string }[] = [];
  const customPosts: { user: string; mediaId: string; name: string; replacesKey?: string }[] = [];
  const catalogue = { stillDelayMs: 0 };
  const stills = new Set<string>();
  const stillBytes = noisePng(8, 8, 7);
  const wireReact = (r: FakeReact) => ({
    react_key: r.key, react_id: r.id, name: r.name, owner_id: r.owner, rev: r.rev, deleted: r.deleted, renderer: r.renderer,
    static_path: `media/${r.still}`, animation_path: r.renderer === 'svg' ? null : `media/${r.media}`, sha256: r.sha256,
  });
  const readBody = async (req: http.IncomingMessage) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    return Buffer.concat(parts).toString();
  };
  /** POST /reacts/custom (CustomService.Create): per-owner sha256 dedupe, `replaces_key` keeps the key and bumps the rev. */
  const createCustom = (user: string, body: { media_id?: string; name?: string; replaces_key?: string }, res: http.ServerResponse) => {
    const name = (body.name ?? '').trim();
    const rec = body.media_id ? opts.record?.(body.media_id) : null;
    customPosts.push({ user, mediaId: body.media_id ?? '', name, ...(body.replaces_key !== undefined && { replacesKey: body.replaces_key }) });
    if (!name || !rec) return json(res, 400, { error: 'bad_request' });
    if (rec.size > 10 << 20) return json(res, 422, { status: 'rejected', error: 'too_big' });
    const head = rec.mime === 'application/json' ? 'lottie' : rec.mime === 'image/svg+xml' ? 'svg' : null;
    if (!head) return json(res, 422, { status: 'rejected', error: 'bad_format' });
    const same = [...reacts.values()].find((r) => r.owner === user && !r.deleted && r.sha256 === rec.sha256);
    if (same) return json(res, 200, { status: 'ready', react_key: same.key, rev: same.rev, react: wireReact(same) });
    let react = body.replaces_key ? reacts.get(body.replaces_key) : undefined;
    if (body.replaces_key && (!react || react.owner !== user || react.deleted)) return json(res, 404, { error: 'not_found' });
    const still = randomUUID();
    stills.add(still);
    if (react) Object.assign(react, { name, rev: ++reactsRev, renderer: head, media: body.media_id!, still, sha256: rec.sha256, changedAt: Date.now() });
    else {
      const n = reacts.size + 1;
      react = { key: `c${n}-${randomUUID().slice(0, 8)}`, id: `rid-${n}`, name, owner: user, rev: ++reactsRev, deleted: false, renderer: head, media: body.media_id!, still, sha256: rec.sha256, changedAt: Date.now() };
      reacts.set(react.key, react);
    }
    return json(res, 200, { status: 'ready', react_key: react.key, rev: react.rev, react: wireReact(react) });
  };

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const user = String(req.headers['x-chat-user'] ?? '');
    const device = String(req.headers['x-chat-device'] ?? '');
    const asStill = req.method === 'GET' ? /^\/media\/([0-9a-f-]{36})$/.exec(url.pathname) : null;
    if (asStill && stills.has(asStill[1]!)) {
      if (!user || !device) return json(res, 401, { error: 'no identity' });
      stillGets.push({ user, id: asStill[1]! });
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(stillBytes); }, catalogue.stillDelayMs);
      return;
    }
    // POST /reacts/pull is the pull below, not a catalogue key (it used to be shadowed here and answered 404).
    if ((url.pathname === '/reacts' || url.pathname.startsWith('/reacts/')) && url.pathname !== '/reacts/pull') {
      if (!user || !device) return json(res, 401, { error: 'no identity' });
      if (req.method === 'GET' && url.pathname === '/reacts') {
        const since = Number(url.searchParams.get('since_rev'));
        const keys = new Set((url.searchParams.get('keys') ?? '').split(',').filter(Boolean));
        const rows = [...reacts.values()].filter((r) => r.rev > since && (r.owner === user || keys.has(r.key)));
        return json(res, 200, { reacts: rows.map(wireReact), rev: reactsRev });
      }
      if (req.method === 'POST' && url.pathname === '/reacts/custom') {
        void readBody(req).then((raw) => createCustom(user, JSON.parse(raw) as Parameters<typeof createCustom>[1], res));
        return;
      }
      const key = decodeURIComponent(url.pathname.slice('/reacts/'.length));
      const react = reacts.get(key);
      if (req.method === 'GET') return react ? json(res, 200, wireReact(react)) : json(res, 404, { error: 'not_found' });
      if (req.method === 'DELETE') {
        if (!react || react.owner !== user) return json(res, 404, { error: 'not_found' });
        react.deleted = true;
        react.rev = ++reactsRev;
        res.writeHead(204);
        res.end();
        return;
      }
      return json(res, 404, { error: 'not_found' });
    }
    if (req.method === 'POST' && url.pathname === '/reacts/pull') {
      if (!user || !device) return json(res, 401, { error: 'no identity' });
      void readBody(req).then((raw) => {
        const body = JSON.parse(raw) as PullBody;
        reactPulls.push({ user, device, body });
        return json(res, 200, pullAnswer(user, body));
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/difference') {
      if (!user || !device) return json(res, 401, { error: 'no identity' });
      const pts = Number(url.searchParams.get('pts'));
      if (failNext.delete('difference')) return json(res, 503, { error: 'retry' });
      const page = differencePage(pts, user);
      httpAsked.push({ user, device, pts, more: page.more, tooFar: 'too_far' in page });
      return json(res, 200, page);
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      if (!user || !device) return json(res, 401, { error: 'no identity' });
      const conv = Number(url.searchParams.get('conv_id'));
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
      historyAsked.push([conv, before]);
      const rows = [...(history.get(conv) ?? [])].sort((a, b) => a.seq - b.seq).filter((m) => before === undefined || m.seq < before).slice(-50);
      return json(res, 200, { conv_id: conv, messages: rows.map((m) => wire(conv, m)), receipts: before === undefined ? receiptsOf([conv], user) : [] });
    }
    if (opts.media) return proxy(req, res, opts.media);
    json(res, 404, { error: 'not_found' });
  });

  const difference: DifferencePort & { history(convId: number, before?: number): Promise<HistoryPageIn> } = {
    async history(conv, before) {
      return historyPage(conv, before);
    },
    async getDifference(pts) {
      asked.push(pts);
      if (failNext.delete('difference')) throw Object.assign(new Error('difference unavailable'), { kind: 'unavailable', retryable: true });
      const page = differencePage(pts);
      const tooFar = 'too_far' in page ? page.too_far : undefined;
      return {
        updates: page.updates.map(updateFromWire), pts: page.pts, more: page.more,
        receipts: page.receipts.map((r) => ({ convId: r.conv_id, user: r.user, deliveredId: r.delivered_id, readId: r.read_id, readAt: r.read_at > 0 ? r.read_at : null })),
        ...(tooFar && { tooFar: { pts: tooFar.pts, convs: tooFar.convs.map((h) => ({ convId: h.conv_id, lastServerId: h.last_server_id, readId: h.read_id, lastTs: h.last_ts })) } }),
      };
    },
    reset() {},
  };

  const server = (opts.createServer ?? net.createServer)((sock) => {
    sockets.add(sock);
    sock.on('close', () => { sockets.delete(sock); who.delete(sock); });
    sock.on('error', () => undefined);
    const decoder = new FrameDecoder();
    sock.on('data', (chunk) => {
      for (const f of decoder.push(chunk)) {
        const p = f.payload as Record<string, unknown>;
        const speaker = who.get(sock)?.user;
        received.push({ type: f.type, payload: p, ...(speaker !== undefined && { user: speaker, device: who.get(sock)?.device, asks: httpAsked.filter((a) => a.user === speaker).length }) });
        const reply = (t: FrameType, body: unknown) => sock.write(encodeFrame(t, body));
        if (f.type === FrameType.Hello) {
          // An offline user's connection drops before HELLO_OK, as a dead network would.
          if (typeof p.user === 'string' && offlineUsers.has(p.user)) { sock.destroy(); return; }
          if (p.v !== PROTOCOL_VERSION || typeof p.user !== 'string' || typeof p.device !== 'string') {
            reply(FrameType.Error, { code: 'bad_request', message: 'bad HELLO' });
            sock.destroySoon();
            return;
          }
          const { user, device } = p;
          who.set(sock, { user, device });
          const media = httpBase ?? opts.media;
          const last = [...history.values()].flat().filter((m) => m.sender === user && m.senderDevice === device)
            .flatMap((m) => m.id ? [m.id] : []).sort((a, b) => a.length - b.length || a.localeCompare(b)).at(-1);
          reply(FrameType.HelloOK, { node, server_ts: opts.clock ? opts.clock() : Date.now(), ...(last && { last_client_msg_id: last }), ...(media && { media }) });
        }
        if (f.type === FrameType.Ping) reply(FrameType.Pong, {});
        const actor = who.get(sock);
        if (!actor) continue;
        if (f.type === FrameType.Delivered && Array.isArray(p.items)) {
          for (const item of p.items as { conv_id: number; up_to: number }[]) moveCursor(actor.user, item.conv_id, item.up_to, false);
        }
        if (f.type === FrameType.Read) {
          const conv = p.conv_id as number;
          const { readMoved, read } = moveCursor(actor.user, conv, p.up_to as number, true);
          if (!readMoved) {
            reply(FrameType.ReadAck, { conv_id: conv, up_to: read, pts: 0, pts_count: 0 });
          } else {
            const update: WireUpdate = { pts: log.length + 1, pts_count: 1, kind: 'read', conv_id: conv, read: { up_to: read, read_at: opts.clock ? opts.clock() : Date.now() } };
            log.push(update);
            readOwner.set(update.pts, actor.user);
            reply(FrameType.ReadAck, { conv_id: conv, up_to: read, pts: update.pts, pts_count: 1 });
            if (opts.fanout) {
              for (const peer of sockets) {
                if (peer === sock || !who.has(peer)) continue;
                pushTo(peer, encodeFrame(FrameType.MsgBatch, { updates: [forUser(update, who.get(peer)!.user)] }));
              }
            }
          }
        }
        if (f.type === FrameType.Send || f.type === FrameType.Ack) {
          reply(FrameType.Error, { code: 'bad_request', message: 'frame removed in protocol v6' });
        }
        if (f.type === FrameType.React) {
          // Protocol v10: one batch of ops per chat, answered with each message's counts; the others get a REACT_SIGNAL.
          const conv = p.conv as number;
          const ops = p.ops as { client_react_id: string; msg: number; op: 'add' | 'clear'; emoji?: string; effect?: 'big' }[];
          if (!Number.isSafeInteger(conv) || conv < 1 || !Array.isArray(ops) || ops.length < 1) {
            reply(FrameType.Error, { code: 'bad_request', message: 'bad REACT' });
            continue;
          }
          const ids = ops.map((o) => o.client_react_id);
          if (failNext.delete('react')) {
            reply(FrameType.ReactAckBatch, { conv, ids, status: 'RETRY' });
            continue;
          }
          const rejected: { client_react_id: string; code: string }[] = [];
          const touched = new Map<number, { rev: number; effect?: 'big' }>();
          for (const item of ops) {
            const id = `${actor.user}/${actor.device}/${item.client_react_id}`;
            const seen = reactVerdicts.get(id);
            if (seen) {
              if (seen.rejected) rejected.push(seen.rejected);
              continue;
            }
            const mk = `${conv}/${item.msg}`;
            const stored = (history.get(conv) ?? []).some((m) => m.seq === item.msg);
            const set = reactSets.get(mk) ?? { rev: 0, counts: new Map(), at: new Map(), changedAt: 0 };
            const mine = set.counts.get(actor.user) ?? new Map<string, number>();
            let verdict: ReactVerdict = {};
            if (!stored || recalled.has(mk)) verdict = { rejected: { client_react_id: item.client_react_id, code: 'unknown_message' } };
            else if (item.op === 'add' && !item.emoji) verdict = { rejected: { client_react_id: item.client_react_id, code: 'unknown_react' } };
            else {
              const before = JSON.stringify([...mine]);
              if (item.op === 'add') {
                mine.set(item.emoji!, (mine.get(item.emoji!) ?? 0) + 1);
                set.at.set(`${actor.user}\0${item.emoji!}`, Date.now());
              }
              else if (item.emoji) mine.delete(item.emoji);
              else mine.clear();
              // An empty clear changes nothing: same rev, no SIGNAL.
              if (item.op === 'add' || JSON.stringify([...mine]) !== before) {
                if (mine.size > 0) set.counts.set(actor.user, mine);
                else set.counts.delete(actor.user);
                set.rev++;
                set.changedAt = Date.now();
                reactSets.set(mk, set);
                touched.set(item.msg, { rev: set.rev, ...(item.effect && { effect: item.effect }) });
              }
            }
            if (verdict.rejected) rejected.push(verdict.rejected);
            reactVerdicts.set(id, verdict);
          }
          const msgs = [...new Set(ops.filter((o) => !rejected.some((r) => r.client_react_id === o.client_react_id)).map((o) => o.msg))].map((msg) => {
            const set = reactSets.get(`${conv}/${msg}`);
            const counts: Record<string, number> = {};
            for (const byKey of set?.counts.values() ?? []) for (const [k, n] of byKey) counts[k] = (counts[k] ?? 0) + n;
            return { msg, rev: set?.rev ?? 0, counts, mine: [...(set?.counts.get(actor.user)?.keys() ?? [])].sort() };
          });
          if (!swallowFor.has(actor.user)) reply(FrameType.ReactAckBatch, { conv, ids, status: 'OK', msgs, ...(rejected.length > 0 && { rejected }) });
          if (opts.fanout && touched.size > 0) {
            // commit_ms: this fake commits in memory, so "after the commit" is now (the core stamps it after COMMIT).
            const commitMs = Date.now();
            const signal = { type: 'REACT_SIGNAL', conv, msgs: [...touched].map(([msg, t]) => ({ msg, rev: t.rev, by: actor.user, ...(t.effect && { effect: t.effect }), commit_ms: commitMs })) };
            for (const peer of sockets) if (peer !== sock && who.has(peer)) pushTo(peer, encodeFrame(FrameType.ReactSignal, signal));
          }
          continue;
        }
        if (f.type !== FrameType.SendBatch) continue;

        const conv = p.conv_id as number;
        const items = p.items as SendItem[];
        if (!Number.isSafeInteger(conv) || conv < 1 || !Array.isArray(items) || items.length < 1 || items.length > BATCH_MAX) {
          reply(FrameType.Error, { code: 'bad_request', message: 'bad SEND_BATCH' });
          continue;
        }
        if (failNext.delete('send')) {
          reply(FrameType.AckBatch, { conv_id: conv, status: 'retry' });
          continue;
        }
        if (opts.sendRate) {
          const wait = takeN(`${actor.user}/${actor.device}`, items.length);
          if (wait > 0) {
            rateLimited++;
            reply(FrameType.AckBatch, { conv_id: conv, status: 'rate_limited', retry_after_ms: wait });
            continue;
          }
        }
        const list = history.get(conv) ?? [];
        const updates: WireUpdate[] = [];
        const verdicts: AckItem[] = [];
        for (const item of items) {
          const id = item.client_msg_id;
          const ref = item.attachment;
          // IDs are scoped by sender and device. The backend also refuses changing the message for an existing ID.
          const existing = [...history.values()].flat().find((m) => m.id === id && m.sender === actor.user && m.senderDevice === actor.device);
          if (existing && (!list.includes(existing) || existing.body !== item.body || existing.attachment?.media_id !== ref?.media_id || existing.attachment?.name !== ref?.name)) {
            verdicts.push({ client_msg_id: id, status: 'rejected', code: 'id_reused' });
            continue;
          }
          const rec = ref ? opts.record?.(ref.media_id) : undefined;
          if (!existing && ref && !rec) {
            verdicts.push({ client_msg_id: id, status: 'rejected', code: 'attachment_unusable' });
            continue;
          }
          const seq = existing?.seq ?? (list.at(-1)?.seq ?? 0) + 1;
          let update = existing ? log.find((u) => u.conv_id === conv && u.server_id === seq) : undefined;
          if (!existing) {
            if (ref) opts.onAttachment?.(ref.media_id);
            const attachment = ref && rec ? { media_id: ref.media_id, name: ref.name, ...rec } : undefined;
            const message: FakeMessage = { seq, body: item.body, id, sender: actor.user, senderDevice: actor.device, ts: liveTs(seq), ...(attachment && { attachment }) };
            list.push(message);
            history.set(conv, list);
            update = append(conv, wire(conv, message));
            updates.push(update);
          }
          verdicts.push({
            client_msg_id: id, status: existing ? 'dup' : 'ok', server_msg_id: `s${seq}`, server_id: seq,
            ts: existing?.ts ?? update?.message?.ts ?? liveTs(seq),
            ...(update && { pts: update.pts, pts_count: update.pts_count }),
          });
        }
        if (!swallowFor.has(actor.user)) reply(FrameType.AckBatch, { conv_id: conv, items: verdicts });
        if (opts.fanout && updates.length) {
          const push = encodeFrame(FrameType.MsgBatch, { updates });
          for (const peer of sockets) if (peer !== sock && who.has(peer)) pushTo(peer, push);
        }
      }
    });
  });
  return {
    received,
    /** Messages observed on the wire, in batch and item order. */
    get sentItems() {
      return sendItemsOf(received);
    },
    failNext,
    /** The getDifference calls, by the pts they asked from. */
    asked,
    /** The history calls: [conv_id, before]. */
    historyAsked,
    /** GET /difference calls over HTTP (with `http`), by user and device. */
    httpAsked,
    /** The HTTP base HELLO_OK names (with `http`), once listening. */
    get httpUrl() { return httpBase; },
    /** Test hook: the next `n` MSG_BATCH frames to `user` are lost on the way (getDifference must fill the hole). */
    dropNextBatch(user: string, n = 1) { dropFor.set(user, (dropFor.get(user) ?? 0) + n); },
    /** Test hook: `user` loses every connection and cannot connect until `online` (pushes meanwhile only reach the log). */
    offline(user: string) {
      offlineUsers.add(user);
      for (const [s, w] of who) if (w.user === user) s.destroy();
    },
    online(user: string) { offlineUsers.delete(user); },
    /** Test hook: `user`'s SEND and REACT batches are written but their ack never arrives, until `swallowAcks(user, false)`. */
    swallowAcks(user: string, on = true) { if (on) swallowFor.add(user); else swallowFor.delete(user); },
    /** How many SEND_BATCH frames the send limiter refused (with `sendRate`). */
    get rateLimited() { return rateLimited; },
    /** The SEND_BATCH frames as they arrived: each one's client_msg_ids, in item order. */
    get batches() {
      return received.filter((f) => f.type === FrameType.SendBatch).map((f) => (f.payload.items as SendItem[]).map((i) => i.client_msg_id));
    },
    /** The REACT frames as they arrived: each one's client_react_ids, in item order. */
    get reactBatches() {
      return received.filter((f) => f.type === FrameType.React).map((f) => (f.payload.ops as { client_react_id: string }[]).map((i) => i.client_react_id));
    },
    /** The POST /reacts/pull calls as they arrived: who asked and the body (queue, mode, chats). */
    get reactPulls() { return reactPulls; },
    /** The react catalogue as the server holds it (custom reacts only), the still downloads (who, which), and the custom POSTs. */
    get reactCatalogue() { return [...reacts.values()].map((r) => ({ ...r })); },
    get stillGets() { return stillGets; },
    get customPosts() { return customPosts; },
    /** Test hook: every still download answers this many ms late (the pill shows its placeholder meanwhile). */
    set stillDelayMs(ms: number) { catalogue.stillDelayMs = ms; },
    /** The REACT frames with who sent them and how many GET /difference calls that user had made by then. */
    get reactFrames() {
      return received.filter((f) => f.type === FrameType.React)
        .map((f) => ({ user: f.user, asks: f.asks ?? 0, ops: f.payload.ops as { client_react_id: string; msg: number; op: string; emoji?: string; effect?: string }[] }));
    },
    /** The reaction set the server holds for a message: its rev and every member's count per react. */
    reactions(conv: number, seq: number) {
      const set = reactSets.get(`${conv}/${seq}`);
      return { rev: set?.rev ?? 0, rows: set ? reactRows(set).map((r) => ({ user: r.user_id, key: r.react_key, count: Number(r.count) })) : [] };
    },
    /** Test hook: the message is recalled for good, so every later tap on it is rejected `unknown_message`. */
    recall(conv: number, seq: number) { recalled.add(`${conv}/${seq}`); },
    /** The messages the server holds for a conversation, oldest first. */
    stored(conv: number) { return [...(history.get(conv) ?? [])].sort((a, b) => a.seq - b.seq); },
    /** Every connected socket's HELLO identity. */
    connected() { return [...who.values()]; },
    difference,
    async listen(port = 0) {
      await listen(server, port);
      if (opts.http && httpBase === null) {
        await listen(httpServer as unknown as net.Server, opts.httpPort ?? 0);
        httpBase = `http://127.0.0.1:${(httpServer.address() as net.AddressInfo).port}`;
      }
      return (server.address() as net.AddressInfo).port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (httpServer.listening) {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    },
    /** A new message from alice, pushed live in a MSG_BATCH (and kept in the log for getDifference). */
    push(conv: number, seq: number, body: string) {
      const message: FakeMessage = { seq, body, sender: 'alice' };
      const list = history.get(conv) ?? [];
      list.push(message);
      history.set(conv, list);
      const update = append(conv, wire(conv, message, liveTs(seq)));
      const frame = encodeFrame(FrameType.MsgBatch, { updates: [update] });
      for (const s of sockets) pushTo(s, frame);
    },
    /** Puts a message in the log without pushing it: getDifference brings it. */
    hold(conv: number, seq: number, body: string) {
      const message: FakeMessage = { seq, body, sender: 'alice' };
      const list = history.get(conv) ?? [];
      list.push(message);
      history.set(conv, list);
      append(conv, wire(conv, message, liveTs(seq)));
    },
  };
}


import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { chromium, expect, type Browser, type BrowserContext, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { parseServerList } from '../../../scripts/web/relay';
import { FrameDecoder, FrameType, encodeFrame, type Frame } from '../../../src/chat/adapters/server/frame';
import type { LogRow } from '../../../src/shared/domain/chat-domain';
import { foldLogRows, TOTAL_USER, type MsgReactRows } from '../../../src/shared/domain/react-state';
import { devicePulls, readRunEvents } from '../../helpers/reaction/pull-trace';
import { recordSeries } from '../../helpers/reaction/series';
import { fpsWindows, percentile } from '../../helpers/reaction/stats';
import { BUILTIN_KEYS, type IconReading } from '../../helpers/reaction/svg-icons';
import { parseReactionConfig } from '../../../src/shared/reaction-config';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { installProbes, readProbes, type Probes } from './probes';

// Shared helpers of the live OKR specs (live-*.spec.ts): a real chat stack from `scripts/test-live.sh ui` (own database, own ports),
// real web devices in Chromium on it, wire devices that speak protocol v11 for noise and seeding, a counting proxy in front of the
// chat server, and the server's own react log (GET /reacts/log, folded the way a device folds it) as the truth. Nothing here touches the demo stack.

const ASSETS_DIR = '.run/web-chat/client';
export const LONG_TASK_MS = 50;

export interface LiveEnv {
  /** The chat server (CS) as the runner passes it: host:port. */
  server: string;
  password: string;
  authUrl: string;
  /** The core's public HTTP base: /reacts/log and /difference. */
  coreUrl: string;
}

/** The live runner's environment, or null when the spec runs outside it (then it skips). */
export function liveEnv(): LiveEnv | null {
  const server = process.env.DESKFLOW_WEB_E2E_SERVER;
  const password = process.env.DESKFLOW_WEB_E2E_PASSWORD;
  const authUrl = process.env.CHAT_AUTH_URL;
  const coreUrl = process.env.DESKFLOW_MEDIA_SERVER;
  if (!server || !password || !authUrl || !coreUrl) return null;
  return { server, password, authUrl, coreUrl };
}

export const LIVE_SKIP = 'needs the live runner: bash scripts/test-live.sh ui tests/e2e/reaction/<spec> (DESKFLOW_WEB_E2E_SERVER, _PASSWORD, CHAT_AUTH_URL)';

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A run-unique account name, so a database that outlives runs never meets an earlier run's people. */
export const accountName = (run: string, role: string) => `${role}-${run}`;
export const runId = () => randomUUID().slice(0, 6);

/** Adds accounts with the shared password (the runner's `chat` binary, same as web-parity-live.spec.ts). */
export function addUsers(live: LiveEnv, names: string[], display: Readonly<Record<string, string>> = {}): void {
  for (const name of names) {
    const shown = display[name] ? ['--display', display[name]] : [];
    execFileSync(path.resolve('.run/live/chat'), ['user', 'add', name, ...shown, '--password-stdin'], { input: `${live.password}\n`, env: process.env, stdio: ['pipe', 'ignore', 'inherit'] });
  }
}

/** The account service's access token for one device of a user (it is also the Bearer of the core's HTTP API and the HELLO token). */
export async function login(live: LiveEnv, user: string, device: string): Promise<string> {
  const res = await fetch(`${live.authUrl}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: user, password: live.password, device_id: device, platform: 'cli' }),
  });
  if (!res.ok) throw new Error(`login ${user}: ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** A group of `owner` and `members` (the directory call of "New chat"); returns its conv id. */
export async function createGroup(live: LiveEnv, owner: string, members: string[], title: string): Promise<number> {
  const token = await login(live, owner, 'setup');
  const res = await fetch(`${live.authUrl}/conversations`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ kind: 'group', title, members }),
  });
  if (!res.ok) throw new Error(`create group: ${res.status}`);
  return ((await res.json()) as { conv_id: number }).conv_id;
}

// ---- the wire: protocol v11 frames over TCP ----

export interface AckItem { client_msg_id: string; status: string; code?: string; server_id?: number }

/** One device on the real chat server's TCP port: HELLO, SEND_BATCH and REACT. Frames it is pushed are dropped unread (they are
 * the other members' traffic); only the answers it waits for are kept. */
export class WireDevice {
  private readonly decoder = new FrameDecoder();
  private readonly acks = new Map<string, (item: AckItem) => void>();
  private readonly reactAcks = new Map<string, (ack: { status: string; ids: string[] }) => void>();
  private opened: (() => void) | null = null;
  private failed: ((e: Error) => void) | null = null;
  readonly stats = { sent: 0, ok: 0, rejected: 0, rateLimited: 0, retry: 0, errors: 0 };
  readonly sentAt: number[] = [];

  private constructor(private readonly sock: net.Socket, readonly user: string) {}

  static async connect(live: LiveEnv, user: string, device: string): Promise<WireDevice> {
    const token = await login(live, user, device);
    const [host, port] = live.server.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
    const sock = net.connect({ host, port: Number(port) });
    sock.setNoDelay(true);
    const wire = new WireDevice(sock, user);
    await new Promise<void>((resolve, reject) => {
      wire.opened = resolve;
      wire.failed = reject;
      sock.on('error', reject);
      sock.on('data', (chunk) => wire.onData(chunk));
      sock.on('connect', () => sock.write(encodeFrame(FrameType.Hello, { v: 11, user, device, token, pts: 0 })));
    });
    return wire;
  }

  private onData(chunk: Buffer) {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (e) {
      this.failed?.(e as Error);
      return;
    }
    for (const f of frames) {
      const p = f.payload as Record<string, unknown>;
      if (f.type === FrameType.HelloOK) this.opened?.();
      else if (f.type === FrameType.AckBatch) {
        if (p.status === 'rate_limited') this.stats.rateLimited += 1;
        else if (p.status === 'retry') this.stats.retry += 1;
        for (const item of (p.items as AckItem[] | undefined) ?? []) {
          if (item.status === 'ok' || item.status === 'dup') this.stats.ok += 1; else this.stats.rejected += 1;
          this.acks.get(item.client_msg_id)?.(item);
          this.acks.delete(item.client_msg_id);
        }
      } else if (f.type === FrameType.ReactAckBatch) {
        const ack = p as { status: string; ids: string[] };
        for (const id of ack.ids ?? []) { this.reactAcks.get(id)?.(ack); this.reactAcks.delete(id); }
      } else if (f.type === FrameType.Error) {
        this.stats.errors += 1;
        this.failed?.(new Error(`${this.user}: ERROR ${JSON.stringify(p)}`));
      }
    }
  }

  /** Sends one message and resolves with its verdict (null on a timeout: a lost message is counted by the caller). */
  async send(conv: number, body: string, timeoutMs = 10_000): Promise<AckItem | null> {
    const id = randomUUID();
    const done = new Promise<AckItem | null>((resolve) => {
      this.acks.set(id, resolve);
      setTimeout(() => { if (this.acks.delete(id)) resolve(null); }, timeoutMs);
    });
    this.stats.sent += 1;
    this.sentAt.push(Date.now());
    this.sock.write(encodeFrame(FrameType.SendBatch, { conv_id: conv, items: [{ client_msg_id: id, body }] }));
    return done;
  }

  /** Sends one REACT of one op and waits for its REACT_ACK_BATCH. `effect: 'big'` is a long press (the receiver plays the big clip). */
  async react(conv: number, msg: number, emoji: string, effect?: 'big'): Promise<void> {
    const id = randomUUID();
    const done = new Promise<{ status: string }>((resolve, reject) => {
      this.reactAcks.set(id, resolve);
      setTimeout(() => reject(new Error(`${this.user}: no REACT_ACK_BATCH`)), 10_000);
    });
    this.sock.write(encodeFrame(FrameType.React, { conv, ops: [{ client_react_id: id, msg, op: 'add', emoji, ...(effect && { effect }) }] }));
    const ack = await done;
    if (ack.status !== 'OK') throw new Error(`${this.user}: REACT answered ${ack.status}`);
  }

  /** Sends one clear (of `emoji`, or of everything when absent) and waits for its REACT_ACK_BATCH. */
  async clear(conv: number, msg: number, emoji?: string): Promise<void> {
    const id = randomUUID();
    const done = new Promise<{ status: string }>((resolve, reject) => {
      this.reactAcks.set(id, resolve);
      setTimeout(() => reject(new Error(`${this.user}: no REACT_ACK_BATCH`)), 10_000);
    });
    this.sock.write(encodeFrame(FrameType.React, { conv, ops: [{ client_react_id: id, msg, op: 'clear', ...(emoji && { emoji }) }] }));
    const ack = await done;
    if (ack.status !== 'OK') throw new Error(`${this.user}: REACT clear answered ${ack.status}`);
  }

  close() { this.sock.destroy(); }
}

// ---- the server's truth ----

/** What the server holds for one message: `rev` is the seq of its newest log row (0: no row), `counts` the total per emoji, `mine` the user's own emojis. */
export interface TruthMsg { rev: number; counts: Record<string, number>; mine: string[] }

interface WireLogPage { status: string; rows?: LogRow[] | null; last_seq?: number; log_start_seq?: number; more?: boolean }

/** GET /reacts/log as `user`: every row of the chat's log, page after page from the start of what the server keeps. */
export async function readLog(live: LiveEnv, user: string, conv: number): Promise<LogRow[]> {
  const token = await login(live, user, 'truth');
  const rows: LogRow[] = [];
  for (let since = 0; ;) {
    const res = await fetch(`${live.coreUrl}/reacts/log?conv=${conv}&since=${since}&limit=500`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`reacts/log as ${user}: ${res.status}`);
    const page = (await res.json()) as WireLogPage;
    if (page.status !== 'OK') throw new Error(`reacts/log as ${user}: ${page.status}`);
    const got = page.rows ?? [];
    rows.push(...got);
    if (!page.more || got.length === 0) return rows;
    since = got[got.length - 1]!.seq;
  }
}

/** The server's truth as `user`: the chat's log folded per message exactly as a device folds it (adds minus clears; a message with no
 * row reads as empty). It is what every device's screen must equal once things are quiet. */
export async function pullTruth(live: LiveEnv, user: string, conv: number, msgs: number[]): Promise<Map<number, TruthMsg>> {
  const askedAt = Date.now();
  const log = await readLog(live, user, conv);
  const truth = new Map<number, TruthMsg>();
  for (const msg of msgs) {
    const fold = foldLogRows([] as MsgReactRows, 0, log.filter((r) => r.msg === msg), user);
    const counts: Record<string, number> = {};
    const mine: string[] = [];
    for (const r of fold.rows) {
      if (r.userId === TOTAL_USER) counts[r.reactKey] = r.count;
      else if (r.userId === user) mine.push(r.reactKey);
    }
    truth.set(msg, { rev: fold.rev, counts, mine: mine.sort() });
  }
  // Kept for the run's `pull-trace` series: what each device (user) was told, and when (see saveLiveSeries).
  for (const [msg, t] of truth) pullTrace.push({ asked_at: askedAt, answered_at: Date.now(), user, conv, msg, rev: t.rev, counts: nonZero(t.counts), mine: t.mine });
  return truth;
}

const pullTrace: object[] = [];

/** Writes what the proxy saw and what the server answered to the run's series (.run/okr-runs/<run_id>/series/):
 *   proxy-frames   one row per REACT op the clients sent, with its client_react_id (the key that joins a tap to its ACK, signal and pull)
 *   proxy-answers  one row per REACT_ACK_BATCH
 *   pull-trace     one row per message of every truth read (GET /reacts/log folded) this spec made as a user (rev = newest seq, counts, mine)
 *   device-pulls   one row per react.pull_end a device reported to the collector (device, msgs, bytes, status, ts): what each device
 *                  asked and got, where pull-trace is the server's truth. Read from the run's collector file after the page sink's
 *                  1 s batch has had time to arrive; nothing when observing is off for the run (no OKR_RUN_ID or no collector file).
 * `kr` names the criterion (kr2, kr3...) so specs of one run share the files. Clears the pull trace it wrote. */
export async function saveLiveSeries(kr: string, proxy: CsProxy): Promise<void> {
  recordSeries('proxy-frames', proxy.frames.flatMap((f) => (f.ops ?? []).map((o) => ({ kr, at: f.at, user: f.user, client_react_id: o.id, msg: o.msg, op: o.op, ...(o.emoji && { emoji: o.emoji }) }))));
  recordSeries('proxy-answers', proxy.answers.map((a) => ({ kr, ...a })));
  recordSeries('pull-trace', pullTrace.splice(0).map((r) => ({ kr, ...r })));
  const run = process.env.OKR_RUN_ID;
  if (!run) return;
  // The page's sink sends every second: the last pulls of the spec are still on their way.
  await new Promise((resolve) => setTimeout(resolve, SINK_BATCH_MS + 500));
  recordSeries('device-pulls', devicePulls(readRunEvents(run), { seen: savedPullEvents, since: processStart }).map((r) => ({ kr, ...r })));
}

const SINK_BATCH_MS = 1000;
/** Events already saved by this process, and when it started: a run holds the events of every KR, each KR's process takes its own. */
const savedPullEvents = new Set<string>();
const processStart = Date.now();

/** Counts without the zero entries, as a plain comparable record. */
export const nonZero = (counts: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : 1)));

// ---- a counting proxy in front of the chat server ----

export interface SentFrame { at: number; user: string; type: number; ids?: string[]; ops?: { id: string; msg: number; op: string; emoji?: string }[] }

/** What the server answered to a REACT: REACT_ACK_BATCH's status (OK, RATE_LIMITED, RETRY) and how many ops it covered. */
export interface AnsweredReact { at: number; user: string; status: string; ids: number; retryAfterMs?: number; /** The log seq the OK answer gave each op, by the message the op was on (`rev` is the seq: the name the OKR ledger joins on). */ msgs?: { msg: number; rev: number }[] }

export interface CsProxy {
  /** host:port the web bridge dials instead of the chat server. */
  address: string;
  /** Every frame a client sent, in order, with the wall-clock time it left the bridge (HELLO names the user). */
  frames: SentFrame[];
  /** The REACT frames of a user (resends included). */
  reacts(user: string): SentFrame[];
  /** The server's REACT_ACK_BATCH answers, per user, in order. */
  answers: AnsweredReact[];
  /** The REACT_SIGNAL frames the server pushed, in order (what a device was told, before it pulled anything). */
  signals: SeenSignal[];
  /** Cuts every connection through the proxy at once: the devices see the chat server drop and dial again (offline, then online). */
  drop(): void;
  close(): Promise<void>;
}

/** One REACT_SIGNAL as it reached a device: the chat and its log seq (`rev`, the ledger's name). It names no message. */
export interface SeenSignal { at: number; user: string; conv: number; rev: number }

/** A TCP proxy to the chat server that decodes the client-to-server direction. It counts requests where the server sees them,
 * so a web device (Worker through the bridge) and a desktop device are measured the same way.
 * `media`: the HTTP base every HELLO_OK names as the core's (a desktop device takes its /reacts and /media base from it), so a spec can
 * put its own forwarding proxy between the desktop app and the real core, as the web bridge's mediaUrl does for a web device. */
export async function startCsProxy(live: LiveEnv, opts: { media?: string } = {}): Promise<CsProxy> {
  const [host, port] = live.server.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
  const frames: SentFrame[] = [];
  const answers: AnsweredReact[] = [];
  const signals: SeenSignal[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect({ host, port: Number(port) });
    sockets.add(client);
    sockets.add(upstream);
    const decoder = new FrameDecoder();
    const answerDecoder = new FrameDecoder();
    let user = '?';
    // The message each REACT op of this device was on, so an ACK's seq per op can be told by message.
    const opMsg = new Map<string, number>();
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on('data', (chunk) => {
      upstream.write(chunk);
      let seen: Frame[];
      try { seen = decoder.push(chunk); } catch { return; }
      const at = Date.now();
      for (const f of seen) {
        const p = f.payload as { user?: string; ops?: { client_react_id: string; msg: number; op: string; emoji?: string }[] };
        if (f.type === FrameType.Hello && p.user) user = p.user;
        if (f.type === FrameType.React) for (const o of p.ops ?? []) opMsg.set(o.client_react_id, o.msg);
        frames.push({ at, user, type: f.type, ...(f.type === FrameType.React && { ops: (p.ops ?? []).map((o) => ({ id: o.client_react_id, msg: o.msg, op: o.op, ...(o.emoji && { emoji: o.emoji }) })) }) });
      }
    });
    upstream.on('data', (chunk) => {
      if (!opts.media) client.write(chunk);
      let seen: Frame[];
      try { seen = answerDecoder.push(chunk); } catch { if (opts.media) client.write(chunk); return; }
      if (opts.media) {
        for (const f of seen) client.write(encodeFrame(f.type as FrameType, f.type === FrameType.HelloOK ? { ...(f.payload as object), media: opts.media } : f.payload));
      }
      for (const f of seen) {
        if (f.type === FrameType.ReactSignal) {
          const s = f.payload as { conv: number; seq: number };
          signals.push({ at: Date.now(), user, conv: s.conv, rev: s.seq });
          continue;
        }
        if (f.type !== FrameType.ReactAckBatch) continue;
        const p = f.payload as { status: string; ids?: string[]; retry_after_ms?: number; seqs?: { client_react_id: string; seq: number }[] };
        answers.push({
          at: Date.now(), user, status: p.status, ids: p.ids?.length ?? 0, ...(p.retry_after_ms && { retryAfterMs: p.retry_after_ms }),
          ...(p.seqs && { msgs: p.seqs.flatMap((x) => { const msg = opMsg.get(x.client_react_id); return msg === undefined ? [] : [{ msg, rev: x.seq }]; }) }),
        });
      }
    });
    const end = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    address,
    frames,
    answers,
    signals,
    reacts: (user) => frames.filter((f) => f.user === user && f.type === FrameType.React),
    drop: () => { for (const s of sockets) s.destroy(); },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- web devices ----

/** Which client the live KRs drive: OKR_CLIENT=web (default: the web client in Chromium, through the bridge) or desktop (the built
 * Electron app, `electron-forge package` of the ui runner). Both talk to the same real stack through the same CS proxy. */
export type OkrClient = 'web' | 'desktop';
export const okrClient = (): OkrClient => (process.env.OKR_CLIENT === 'desktop' ? 'desktop' : 'web');

/** The element whose data-state says online / offline: web-status on the web client, chat-status in the desktop app. */
export const statusOf = (page: Page): Locator => page.getByTestId(okrClient() === 'desktop' ? 'chat-status' : 'web-status');

/** What a check's `measured` text starts with: the client and whether its window was on screen. */
export const clientMode = (): string => `${okrClient() === 'desktop' ? 'desktop app' : 'web'}, ${process.env.HEADED === '1' ? 'headed' : 'headless'}`;

export interface LiveWeb {
  browser: Browser;
  bridgeUrl: string;
  /** host:port a desktop device dials as its chat server: the proxy when given, so its frames are counted like a web device's. */
  chatServer: string;
  /** The desktop apps opened on this stack; closed with it. */
  apps: ElectronApplication[];
  close(): Promise<void>;
}

/** The web client served by the real bridge, its chat socket going through `proxy` (when given). `headed` opens a visible window. */
export async function startLiveWeb(live: LiveEnv, proxy: CsProxy | null, headed = false): Promise<LiveWeb> {
  const options = webOptions(live.server, path.resolve(ASSETS_DIR));
  // REACTION_* from this process (the renderer bench sets them per run), as `pnpm web` reads them from .env.
  const withReaction = { ...options, reaction: parseReactionConfig(process.env) };
  const bridge = await startWebServer(proxy ? { ...withReaction, chatServers: parseServerList(proxy.address) } : withReaction);
  // BENCH_WEB_GPU=real (the renderer bench): headless Chromium draws with SwiftShader, software GL on the CPU, unless told to
  // use the GPU; with it, WebGL and canvas compositing run on the Mac's GPU through ANGLE's Metal backend, as the desktop app's do.
  const args = process.env.BENCH_WEB_GPU === 'real' && process.platform === 'darwin' ? ['--enable-gpu', '--use-angle=metal', '--ignore-gpu-blocklist'] : [];
  const browser = await chromium.launch({ headless: !headed, args });
  const apps: ElectronApplication[] = [];
  return {
    browser, bridgeUrl: bridge.url, chatServer: proxy?.address ?? live.server, apps,
    close: async () => {
      for (const app of apps.splice(0)) await app.close().catch(() => undefined);
      await browser.close();
      await bridge.close();
    },
  };
}

export interface WebDevice {
  user: string; context: BrowserContext; page: Page;
  /** The page's console errors and warnings, and its uncaught errors. */
  errors: string[];
  /** Every GET /api/reacts/log of this device: when it ended, the status, the chat and cursor it asked from, and the newest seq it got per message. */
  pulls: PullTrace[];
  /** Desktop: the app's userData folder (its downloaded react parts are in `reacts/`). */
  userDataDir?: string;
}

/** One log page a device asked for: `answered` is the newest seq per message among its rows (`rev` is that seq), `since` the cursor it asked from. */
export interface PullTrace { at: number; status: number; conv: number; since: number; answered: { msg: number; rev: number }[]; bytes: number }

/** Signs `user` in on a new device (a fresh profile), waits for it to be online, and opens the conversation named `title`.
 * The rAF and long-task probes are installed from the first frame. */
/** `init`: more init scripts for the device's page (the renderer bench's), installed with the probes, before the first load. */
export async function openWebDevice(web: LiveWeb, live: LiveEnv, user: string, title: string | RegExp, init?: (context: BrowserContext) => Promise<void>): Promise<WebDevice> {
  // RECORD_VIDEO=<dir>: a .webm of the device's page, written when its context closes (off by default).
  const context = await web.browser.newContext({
    viewport: { width: 1280, height: 900 },
    ...(process.env.RECORD_VIDEO && { recordVideo: { dir: process.env.RECORD_VIDEO, size: { width: 1280, height: 900 } } }),
  });
  await installProbes(context);
  await init?.(context);
  await installPlayCounter(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  const pulls: PullTrace[] = [];
  // The log pull is seen as the browser's own request to the bridge, whatever the bridge then does with it.
  const isLog = (url: string) => new URL(url).pathname === '/api/reacts/log';
  const askOf = (url: string) => { const q = new URL(url).searchParams; return { conv: Number(q.get('conv')), since: Number(q.get('since')) }; };
  context.on('requestfinished', async (req) => {
    if (!isLog(req.url())) return;
    try {
      const res = await req.response();
      const raw = res ? await res.body().catch(() => null) : null;
      const body = res?.ok() && raw ? (JSON.parse(raw.toString('utf8')) as { rows?: { msg: number; seq: number }[] | null }) : null;
      const newest = new Map<number, number>();
      for (const r of body?.rows ?? []) newest.set(r.msg, Math.max(newest.get(r.msg) ?? 0, r.seq));
      pulls.push({ at: Date.now(), status: res?.status() ?? 0, bytes: raw?.length ?? 0, ...askOf(req.url()), answered: [...newest].map(([msg, rev]) => ({ msg, rev })) });
    } catch { /* a trace that cannot be read is not worth failing a run for */ }
  });
  context.on('requestfailed', (req) => { if (isLog(req.url())) pulls.push({ at: Date.now(), status: 0, bytes: 0, ...askOf(req.url()), answered: [] }); });
  await page.goto(observedPageUrl(web.bridgeUrl));
  await signInWeb(page, user, live.password);
  await expect(page.getByTestId('web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  const rail = typeof title === 'string' ? new RegExp(`^${title}\\b`) : title;
  await page.getByRole('button', { name: rail }).click({ timeout: 30_000 });
  return { user, context, page, errors, pulls };
}

/** A device of the client this run drives (OKR_CLIENT): a web device as above, or the desktop app signed in as `user` on the same stack
 * with the conversation named `title` open. The desktop app is a real Electron window (its own fresh profile, so several run side by
 * side); its chat socket goes through the run's CS proxy, and CHAT_OBSERVE reaches it from this process's environment, so the board
 * gets the desktop's process CPU, GPU and memory. Its main process fetches the react log straight from the core (HELLO_OK.media),
 * not from the page: `pulls` stays empty there, and the specs only use it for their diagnostic traces. */
/** `opts.userDataDir` (desktop): start from this folder instead of a fresh one (a spec that puts files there first). */
export async function openLiveDevice(
  web: LiveWeb, live: LiveEnv, user: string, title: string | RegExp, init?: (context: BrowserContext) => Promise<void>, opts: { userDataDir?: string } = {},
): Promise<WebDevice> {
  if (okrClient() === 'web') return openWebDevice(web, live, user, title, init);
  const { app, page, userDataDir } = await launchApp({ live: { chatServer: web.chatServer, authUrl: live.authUrl }, ...(opts.userDataDir && { userDataDir: opts.userDataDir }) });
  web.apps.push(app);
  // The probes and the play counter are init scripts: the first window has already loaded, so they run from the reload on.
  const context = app.context();
  await installProbes(context);
  await installPlayCounter(context);
  await init?.(context);
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`));
  await signInDesktop(page, user, 45_000);
  await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  const rail = typeof title === 'string' ? new RegExp(`^${title}\\b`) : title;
  await page.getByRole('button', { name: rail }).click({ timeout: 30_000 });
  return { user, context, page, errors, pulls: [], userDataDir };
}

/** The performance.now() of the page: the clock of the probes' frames and long tasks. */
export const pageNow = (page: Page): Promise<number> => page.evaluate(() => performance.now());

export interface Window { fps: number[]; minFps: number; p5Fps: number; longTasks: number; worstTaskMs: number; probes: Probes }

/** Reads the probes and cuts them to [start, end) of the page clock: frames per 1 s window and the long tasks that began inside. */
export async function readWindow(page: Page, start: number, end: number): Promise<Window> {
  const probes = await readProbes(page);
  expect(probes.longTaskSupported, 'PerformanceObserver(longtask) is not available: a zero count would mean nothing').toBe(true);
  const fps = fpsWindows(probes.frames, start, end);
  const inside = probes.longTasks.filter((t) => t.start >= start && t.start < end);
  return {
    fps,
    minFps: fps.length > 0 ? Math.min(...fps) : 0,
    p5Fps: fps.length > 0 ? percentile(fps, 5) : 0,
    longTasks: inside.filter((t) => t.duration > LONG_TASK_MS).length,
    worstTaskMs: inside.reduce((m, t) => Math.max(m, t.duration), 0),
    probes,
  };
}

// ---- the reaction UI, as a person uses it ----

export const messageRows = (page: Page) => page.getByTestId('chat-message');
/** The row of the message with exactly this text (the whole list is searched: use `.first()` rows on a long thread). */
export const messageWith = (page: Page, body: string) => messageRows(page).filter({ has: page.getByText(body, { exact: true }) });
export const chipOf = (msg: Locator) => msg.locator('button.chat-react-chip');
export const totalOf = (msg: Locator) => msg.getByTestId('react-total');
export const REACT_LABELS = ['Like', 'Heart', 'Haha', 'Wow', 'Sad', 'Angry'] as const;
export const KEY_OF: Record<string, string> = { Like: 'like', Heart: 'heart', Haha: 'haha', Wow: 'wow', Sad: 'sad', Angry: 'angry' };
export const LABEL_OF: Record<string, string> = Object.fromEntries(Object.entries(KEY_OF).map(([label, key]) => [key, label]));

/** Opens the picker bar of THIS message: Zalo PC opens it on hovering the bubble; the round button is the way when hover did not.
 * Another message's bar may be open (one bar at a time): it is not this message's, so the hover closes it and opens this one. */
export async function openBar(page: Page, msg: Locator): Promise<void> {
  const menu = msg.getByRole('menu', { name: 'Pick a reaction' });
  if (await menu.isVisible()) return;
  // Escape closes the other bar: it can sit over this bubble and take the pointer.
  await page.keyboard.press('Escape');
  await msg.locator('.chat-bubble').hover({ timeout: 4_000 });
  if (!(await menu.isVisible())) await msg.getByRole('button', { name: 'React to message' }).click({ timeout: 4_000 });
  await expect(menu).toBeVisible();
}

/** The open bar's reacts stand still: the same boxes two frames apart. The bar moves twice on its own: while it unrolls (the reacts
 * pop in one after another), and after my first tap, when the "Remove my reactions" ✕ joins its end and, the bar being anchored on
 * that side, every react slides about 29 px. Timed clicks read a react's box and click it a moment later, so they wait for both. */
export async function barStill(page: Page): Promise<void> {
  await page.waitForFunction(() => new Promise<boolean>((resolve) => {
    const boxes = () => Array.from(document.querySelectorAll('[role="menu"][aria-label="Pick a reaction"] [role="menuitem"]'))
      .map((e) => { const r = e.getBoundingClientRect(); return `${r.x},${r.y},${r.width}`; }).join('|');
    const before = boxes();
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(before !== '' && before === boxes())));
  }));
}

/** After my first tap: the ✕ has joined the bar and the reacts have slid into their place. */
export async function barSettledAfterFirstTap(page: Page): Promise<void> {
  await expect(page.getByRole('menu', { name: 'Pick a reaction' }).getByRole('menuitem', { name: 'Remove my reactions' })).toBeVisible();
  await barStill(page);
}

/** One react of a message's open bar. */
export const barItem = (msg: Locator, label: string) => msg.getByRole('menuitem', { name: label, exact: true });

/** The centre of each react of the open bar, in page pixels. */
export async function barCentres(page: Page): Promise<Record<string, { x: number; y: number }>> {
  // The bar grows out of its corner (scale 0.5 -> 1) and each cell slides in after it: boxes read before that ends are squeezed
  // toward the corner, and a click at an outer react's centre lands on its neighbour.
  await page.getByRole('menu', { name: 'Pick a reaction' }).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().endTime !== Infinity).map((a) => a.finished)));
  const out: Record<string, { x: number; y: number }> = {};
  for (const label of REACT_LABELS) {
    const box = await page.getByRole('menuitem', { name: label, exact: true }).boundingBox();
    if (!box) throw new Error(`the bar has no ${label}`);
    out[KEY_OF[label]!] = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  return out;
}

/** Runs `step(i)` at `everyMs` apart for `count` steps from now (a step that runs late does not push the next one back), and returns
 * the wall-clock time each step started. */
export async function everyMs(count: number, every: number, step: (i: number) => Promise<void>): Promise<number[]> {
  const t0 = Date.now();
  const started: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const wait = t0 + i * every - Date.now();
    if (wait > 0) await pause(wait);
    started.push(Date.now());
    await step(i);
  }
  return started;
}

/** What a message shows about its reactions, read from the page: per react key the count on the chip. No counts when there is no chip. */
export async function readCounts(msg: Locator): Promise<Record<string, number>> {
  const chip = chipOf(msg);
  if ((await chip.count()) === 0) return {};
  const counts: Record<string, number> = {};
  for (const part of ((await chip.getAttribute('aria-label', { timeout: 5_000 })) ?? '').replace(/^Reactions: /, '').replace(/, sending$/, '').split(', ')) {
    const m = /^(\S+) (\d+)$/.exec(part);
    if (m) counts[m[1]!.toLowerCase()] = Number(m[2]);
  }
  return counts;
}

/** What the device's own IndexedDB holds for a message (its stored rev, the per-react totals, the person's own reacts), read from the page:
 * the Worker's database is the page's origin. Tells a store that is behind (nothing was applied) from a screen that was not redrawn. */
export async function readStoredReacts(page: Page, serverId: number, user: string): Promise<{ rev: number; counts: Record<string, number>; mine: string[] } | null> {
  return page.evaluate(async ({ serverId: id, user: me }) => {
    const open = (name: string) => new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const all = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    for (const info of await indexedDB.databases()) {
      if (!info.name) continue;
      const db = await open(info.name).catch(() => null);
      if (!db) continue;
      try {
        if (!db.objectStoreNames.contains('messageReacts') || !db.objectStoreNames.contains('messages')) continue;
        const tx = db.transaction(['messages', 'messageReacts'], 'readonly');
        const rows = (await all(tx.objectStore('messages').getAll())) as { serverId?: number; reactionRev?: number }[];
        const row = rows.find((r) => r.serverId === id);
        if (!row) continue;
        // v12: one record per reacted message ({totals, mine, who}); `me` is kept for the signature, mine is already apart.
        const reacts = (await all(tx.objectStore('messageReacts').getAll())) as { serverId: number; totals: Record<string, number>; mine: Record<string, number> | null }[];
        const record = reacts.find((r) => r.serverId === id);
        void me;
        return { rev: row.reactionRev ?? 0, counts: { ...(record?.totals ?? {}) }, mine: Object.keys(record?.mine ?? {}).sort() };
      } finally { db.close(); }
    }
    return null;
  }, { serverId, user }).catch(() => null);
}

/** The same, plus the person's own reacts. The click can fail while the chip is being redrawn: the caller tries again. */
export async function readReacts(page: Page, msg: Locator): Promise<{ counts: Record<string, number>; mine: string[] }> {
  const chip = chipOf(msg);
  if ((await chip.count()) === 0) return { counts: {}, mine: [] };
  const label = (await chip.getAttribute('aria-label', { timeout: 5_000 })) ?? '';
  const counts: Record<string, number> = {};
  for (const part of label.replace(/^Reactions: /, '').replace(/, sending$/, '').split(', ')) {
    const m = /^(\S+) (\d+)$/.exec(part);
    if (m) counts[m[1]!.toLowerCase()] = Number(m[2]);
  }
  // An open bar sits over the chip's neighbours: close it first (Escape), then the pointer can reach the chip. A click on the
  // chip opens the reactions dialog; its "You" row names my reacts.
  await page.keyboard.press('Escape');
  await chip.click({ timeout: 5_000 });
  const dialog = page.getByRole('dialog', { name: 'Reactions' });
  await dialog.waitFor({ timeout: 5_000 });
  const you = dialog.getByTestId('reaction-row').filter({ has: page.locator('.chat-reactions-name', { hasText: /^You$/ }) });
  const mine: string[] = [];
  if ((await you.count()) > 0) {
    for (const span of await you.first().locator('.chat-reactions-taps > span[aria-label]').all()) {
      const m = /^(\S+) (\d+)$/.exec((await span.getAttribute('aria-label', { timeout: 5_000 })) ?? '');
      if (m && Number(m[2]) > 0) mine.push(m[1]!.toLowerCase());
    }
  }
  await page.keyboard.press('Escape');
  return { counts, mine: mine.sort() };
}

// ---- did the animation really run? ----

/** `fallback`: the code-drawn burst a tap or long press plays while its clip is not on the device (not counted in tap / big). */
interface PlayCounter { tap: number; big: number; fallback: number }
declare global {
  interface Window { __okrPlays?: PlayCounter }
}

/** Counts the tap and big plays that really start on the page (the play host stops being `hidden`): a frame rate measured while
 * nothing animated says nothing, so the specs report this number next to it. Runs before the app's own scripts. */
export async function installPlayCounter(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const counter: PlayCounter = { tap: 0, big: 0, fallback: 0 };
    window.__okrPlays = counter;
    const count = (el: Element) => {
      if (!el.matches('[data-testid=reaction-lottie-host]') || el.hasAttribute('hidden')) return;
      if (el.hasAttribute('data-fallback')) {
        counter.fallback += 1;
        return;
      }
      const clip = el.getAttribute('data-clip');
      if (clip === 'tap') counter.tap += 1;
      else if (clip === 'big') counter.big += 1;
    };
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes' && r.target instanceof Element) count(r.target);
        for (const n of Array.from(r.addedNodes)) if (n instanceof Element) { count(n); n.querySelectorAll('[data-testid=reaction-lottie-host]').forEach(count); }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
  });
}

export const readPlays = (page: Page): Promise<PlayCounter> => page.evaluate(() => ({ ...(window.__okrPlays ?? { tap: 0, big: 0, fallback: 0 }) }));

/** The built-in react icons on the page now: how many are an <img> of an .svg file, and which are anything else. The SVG run asserts this
 * where the Lottie run asserts plays. Open a message's bar first so all six keys are on the page. */
export const readReactIcons = (page: Page): Promise<IconReading> =>
  page.evaluate((builtin) => {
    const out: IconReading = { keys: [], svg: 0, notSvg: [] };
    for (const el of Array.from(document.querySelectorAll('[data-react-key]'))) {
      const key = el.getAttribute('data-react-key') ?? '';
      if (!builtin.includes(key)) continue;
      if (!out.keys.includes(key)) out.keys.push(key);
      const img = el.querySelector('img');
      if (img && new URL(img.src, document.baseURI).pathname.endsWith('.svg')) out.svg += 1;
      else out.notSvg.push(key);
    }
    return out;
  }, [...BUILTIN_KEYS] as string[]);

// ---- noise ----

export interface NoiseResult { sent: number; saved: number; lost: number; perSec: number; seconds: number }

/** Every device sends `hz` one-message batches a second into `conv` for `seconds` (not waiting for an answer before the next), then
 * waits for the last answers. `saved` counts messages the server stored; `perSec` is saved over the sending window. */
export async function runNoise(devices: WireDevice[], conv: number, hz: number, seconds: number, tag: string): Promise<NoiseResult> {
  const t0 = Date.now() + 200;
  const verdicts: Promise<AckItem | null>[] = [];
  await Promise.all(devices.map(async (d, n) => {
    // Spread the devices over one period so they do not all send on the same tick.
    const offset = (n / devices.length) * (1000 / hz);
    for (let i = 0; i < Math.floor(seconds * hz); i += 1) {
      const wait = t0 + offset + (i * 1000) / hz - Date.now();
      if (wait > 0) await pause(wait);
      verdicts.push(d.send(conv, `${tag} ${d.user} #${i}`));
    }
  }));
  const done = await Promise.all(verdicts);
  const saved = done.filter((v) => v !== null && (v.status === 'ok' || v.status === 'dup')).length;
  return { sent: verdicts.length, saved, lost: verdicts.length - saved, perSec: saved / seconds, seconds };
}

/** Control, run after a window: the long-task probe must see a 120 ms block of the main thread, or "0 long tasks" proves nothing. */
export async function probeControl(page: Page): Promise<boolean> {
  const at = await pageNow(page);
  // As a timer task: a block inside the evaluate call itself runs from the debugger's dispatch and is not a task the observer reports.
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(() => { const t = performance.now(); while (performance.now() - t < 120) { /* busy */ } resolve(); }, 0)));
  await pause(500);
  return (await readProbes(page)).longTasks.some((t) => t.start >= at && t.duration >= 100);
}

/** Records every value the message with this text shows as its reaction total, with the time (a DOM observer, so nothing between two
 * renders is missed). Read with `readTotals`. */
export async function watchTotals(page: Page, body: string): Promise<void> {
  await page.evaluate((text) => {
    const w = window as unknown as { __okrTotals: { t: number; v: string }[] };
    w.__okrTotals = [];
    const read = () => {
      const row = Array.from(document.querySelectorAll('[data-testid=chat-message]')).find((m) => m.textContent?.includes(text));
      const v = row?.querySelector('[data-testid=react-total]')?.textContent ?? '';
      if (w.__okrTotals.at(-1)?.v !== v) w.__okrTotals.push({ t: Date.now(), v });
    };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
    read();
  }, body);
}
export const readTotals = (page: Page) => page.evaluate(() => (window as unknown as { __okrTotals: { t: number; v: string }[] }).__okrTotals);

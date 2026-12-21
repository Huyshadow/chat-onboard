import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { chromium, expect, type Browser, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test';
import { startWebServer } from '../../../scripts/web/server';
import { parseServerList } from '../../../scripts/web/relay';
import { FrameDecoder, FrameType, encodeFrame, type Frame } from '../../../src/chat/adapters/server/frame';
import { observedPageUrl, signInWeb, webOptions } from '../../helpers/web-accounts';
import { launchApp, signInDesktop } from '../helpers';
import { installProbes } from './probes';
import { webClientDir } from './okr-b';
import { fakeServer } from '../../helpers/fake-cs';
import { addUsers, createGroup, liveEnv, login, messageRows, okrClient, openBar, pullTruth, type AckItem, type LiveEnv, type TruthMsg } from './live';

// Helpers of the OKR criterion 4 specs (live-o2o-*.spec.ts). Part A owns live.ts; everything O2O needs on top of it is here:
//  - a gate in front of the chat server that can cut the link, lose the ACKs of REACT, and log what a device sent;
//  - a device whose network can be switched off (the gate for the chat socket, a route for the HTTP calls: Chromium's own offline
//    emulation does not touch an open WebSocket, so `context.setOffline` alone leaves the page online);
//  - a play log: which message's row mounted a play host, and when;
//  - waiting for the chips of a conversation to show given counts, timed inside the page.
// The same code runs on a fake protocol-v11 chat server (OKR_O2O_FAKE=1, for developing the specs; nothing is recorded then).

/** Where the specs run: the live runner's stack, or the protocol-v11 fake (tests/helpers/fake-cs.ts) when developing them. */
export interface World {
  kind: 'live' | 'fake';
  env: LiveEnv;
  /** Creates the accounts (no-op on the fake, which knows every name). */
  addUsers(names: string[]): void;
  /** A group of `owner` and `members`; returns its conversation id and the title the rail shows. */
  group(owner: string, members: string[], title: string): Promise<{ conv: number; rail: string | RegExp }>;
  token(user: string, device: string): Promise<string>;
  /** The core's public HTTP base the web bridge relays /api/difference and /api/reacts/log to (the fake's own on the fake). */
  mediaUrl?: string;
  close?(): Promise<void>;
  /** The size in bytes of the core's answer to the first page of the chat's react log from seq 0 (500 rows at most), as `user` gets it. */
  pullBytes(user: string, conv: number): Promise<number>;
  /** The fake's own record of the GET /reacts/log calls (the fake only). */
  pulls?(): { user: string; device: string; conv: number; since: number; limit: number }[];
  /** What the server holds for these messages, seen by `user`. */
  truth(user: string, conv: number, msgs: number[]): Promise<Map<number, TruthMsg>>;
}

// ---- the wire: one device on the chat server's TCP port ----

/** A device that speaks protocol v11 to the CS: HELLO, SEND_BATCH, REACT. The frames it is pushed are dropped unread. */
export class O2oWire {
  private readonly decoder = new FrameDecoder();
  private readonly acks = new Map<string, (item: AckItem) => void>();
  private readonly reactAcks = new Map<string, (ack: { status: string; ids: string[] }) => void>();
  private opened: (() => void) | null = null;
  private failed: ((e: Error) => void) | null = null;

  private constructor(private readonly sock: net.Socket, readonly user: string) {}

  static async connect(world: World, user: string, device: string): Promise<O2oWire> {
    const token = await world.token(user, device);
    const [host, port] = world.env.server.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
    const sock = net.connect({ host, port: Number(port) });
    sock.setNoDelay(true);
    const wire = new O2oWire(sock, user);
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
    try { frames = this.decoder.push(chunk); } catch (e) { this.failed?.(e as Error); return; }
    for (const f of frames) {
      const p = f.payload as Record<string, unknown>;
      if (f.type === FrameType.HelloOK) this.opened?.();
      else if (f.type === FrameType.AckBatch) {
        for (const item of (p.items as AckItem[] | undefined) ?? []) { this.acks.get(item.client_msg_id)?.(item); this.acks.delete(item.client_msg_id); }
      } else if (f.type === FrameType.ReactAckBatch) {
        const ack = p as { status: string; ids: string[] };
        for (const id of ack.ids ?? []) { this.reactAcks.get(id)?.(ack); this.reactAcks.delete(id); }
      } else if (f.type === FrameType.Error) this.failed?.(new Error(`${this.user}: ERROR ${JSON.stringify(p)}`));
    }
  }

  async send(conv: number, body: string): Promise<AckItem | null> {
    const id = randomUUID();
    const done = new Promise<AckItem | null>((resolve) => {
      this.acks.set(id, resolve);
      setTimeout(() => { if (this.acks.delete(id)) resolve(null); }, 10_000);
    });
    this.sock.write(encodeFrame(FrameType.SendBatch, { conv_id: conv, items: [{ client_msg_id: id, body }] }));
    return done;
  }

  /** One REACT of one add op; resolves when its REACT_ACK_BATCH is OK. */
  async react(conv: number, msg: number, emoji: string): Promise<void> {
    const id = randomUUID();
    const done = new Promise<{ status: string }>((resolve, reject) => {
      this.reactAcks.set(id, resolve);
      setTimeout(() => reject(new Error(`${this.user}: no REACT_ACK_BATCH`)), 10_000);
    });
    this.sock.write(encodeFrame(FrameType.React, { conv, ops: [{ client_react_id: id, msg, op: 'add', emoji }] }));
    const ack = await done;
    if (ack.status !== 'OK') throw new Error(`${this.user}: REACT answered ${ack.status}`);
  }

  close() { this.sock.destroy(); }
}

// ---- the live world ----

export function liveWorld(env: LiveEnv): World {
  return {
    kind: 'live', env,
    addUsers: (names) => addUsers(env, names),
    group: async (owner, members, title) => ({ conv: await createGroup(env, owner, members, title), rail: title }),
    token: (user, device) => login(env, user, device),
    truth: (user, conv, msgs) => pullTruth(env, user, conv, msgs),
    pullBytes: async (user, conv) => {
      const token = await login(env, user, 'bytes');
      const res = await fetch(`${env.coreUrl}/reacts/log?conv=${conv}&since=0&limit=500`, { headers: { authorization: `Bearer ${token}` } });
      return (await res.text()).length;
    },
  };
}

/** The world a spec runs in: the live runner's stack, the fake (OKR_O2O_FAKE=1), or none (the spec skips). */
export async function o2oWorld(): Promise<World | null> {
  const env = liveEnv();
  if (env) return liveWorld(env);
  if (process.env.OKR_O2O_FAKE === '1') return fakeWorld();
  return null;
}

// ---- the gate ----

export interface SentFrame { at: number; type: number; ids: string[]; ops: { id: string; msg: number; op: string; emoji?: string }[] }

export interface Gate {
  /** host:port the web bridge dials instead of the chat server. */
  address: string;
  /** Every frame the device sent (from its HELLO on), in order, with REACT's op ids. */
  frames: SentFrame[];
  reacts(): SentFrame[];
  /** The REACT_ACK_BATCH frames that were lost on the way back to the device. */
  readonly lostAcks: number;
  /** Bytes through the gate since it started: device to server (`up`) and server to device (`down`). */
  readonly bytes: { up: number; down: number };
  /** The link is down: open sockets are destroyed and new ones are closed on arrival. */
  cut(): void;
  restore(): void;
  /** The next `n` REACT_ACK_BATCH frames from the server never reach the device (it sent, the server applied, the answer was lost). */
  loseNextAcks(n: number): void;
  close(): Promise<void>;
}

/** A TCP gate between the web bridge and the chat server, for ONE device. Server to device frames are cut on frame boundaries
 * so a REACT_ACK_BATCH can be dropped without touching the others. `media`, when given, replaces HELLO_OK.media (the core's HTTP
 * base the desktop app calls straight from its main process) so those calls can go through a gate of their own. */
export async function startGate(server: string, media?: string): Promise<Gate> {
  const [host, port] = server.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
  const frames: SentFrame[] = [];
  const sockets = new Set<net.Socket>();
  let down = false;
  let toLose = 0;
  let lost = 0;
  const bytes = { up: 0, down: 0 };
  const listener = net.createServer((client) => {
    if (down) { client.destroy(); return; }
    const upstream = net.connect({ host, port: Number(port) });
    sockets.add(client);
    sockets.add(upstream);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const decoder = new FrameDecoder();
    client.on('data', (chunk) => {
      if (down) return;
      bytes.up += chunk.length;
      upstream.write(chunk);
      let seen: Frame[];
      try { seen = decoder.push(chunk); } catch { return; }
      const at = Date.now();
      for (const f of seen) {
        const p = f.payload as { ops?: { client_react_id: string; msg: number; op: string; emoji?: string }[] };
        const ops = f.type === FrameType.React ? (p.ops ?? []).map((o) => ({ id: o.client_react_id, msg: o.msg, op: o.op, ...(o.emoji && { emoji: o.emoji }) })) : [];
        frames.push({ at, type: f.type, ids: ops.map((o) => o.id), ops });
      }
    });
    // server -> device: whole frames, so one can be dropped.
    let pending = Buffer.alloc(0);
    upstream.on('data', (chunk) => {
      if (down) return;
      bytes.down += chunk.length;
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 5) break;
        const len = pending.readUInt32BE(0);
        if (pending.length < 4 + len) break;
        const frame = pending.subarray(0, 4 + len);
        pending = pending.subarray(4 + len);
        if (frame[4] === FrameType.ReactAckBatch && toLose > 0) { toLose -= 1; lost += 1; continue; }
        if (frame[4] === FrameType.HelloOK && media !== undefined) {
          const hello = JSON.parse(frame.subarray(5).toString('utf8')) as { media?: string };
          if (hello.media !== undefined) { client.write(encodeFrame(FrameType.HelloOK, { ...hello, media })); continue; }
        }
        client.write(frame);
      }
    });
    const end = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${(listener.address() as net.AddressInfo).port}`,
    frames,
    reacts: () => frames.filter((f) => f.type === FrameType.React),
    get lostAcks() { return lost; },
    get bytes() { return { ...bytes }; },
    cut() { down = true; for (const s of sockets) s.destroy(); },
    restore() { down = false; },
    loseNextAcks(n) { toLose = n; },
    close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((resolve) => listener.close(() => resolve())); },
  };
}

/** A plain TCP pass-through to `target` (host:port) that can be cut: the desktop app's HTTP calls to the core go through it, since
 * Playwright can route a page's requests but not those of Electron's main process. Cut, open connections are destroyed (an
 * in-flight call fails) and new ones are closed on arrival, as on a dead link. */
export async function startTcpGate(target: string): Promise<{ address: string; cut(): void; restore(): void; close(): Promise<void> }> {
  const [host, port] = target.replace(/^localhost/, '127.0.0.1').split(':') as [string, string];
  const sockets = new Set<net.Socket>();
  let down = false;
  const listener = net.createServer((client) => {
    if (down) { client.destroy(); return; }
    const upstream = net.connect({ host, port: Number(port) });
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const end = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${(listener.address() as net.AddressInfo).port}`,
    cut() { down = true; for (const s of sockets) s.destroy(); },
    restore() { down = false; },
    close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((resolve) => listener.close(() => resolve())); },
  };
}

// ---- a device with a switchable network ----

export interface O2oDevice {
  user: string;
  context: BrowserContext;
  page: Page;
  gate: Gate;
  /** The element whose data-state says online / offline: web-status on the web client, chat-status in the desktop app. */
  status: Locator;
  /** The network is off: the chat socket is cut and the HTTP calls to the core fail. Returns when the page says it is not online. */
  goOffline(): Promise<void>;
  /** The network is back; returns the wall-clock ms of the switch. */
  goOnline(): Promise<number>;
  close(): Promise<void>;
}

export interface O2oWeb { /** The web device's browser; none for the desktop app. */ browser?: Browser; close(): Promise<void> }

const HTTP_TO_CORE = /\/api\/(difference|history|reacts|media)/;

/** Signs `user` in on a new device whose chat socket goes through its own gate; the conversation named `rail` is opened.
 * Probes (rAF + long tasks) and the play log are installed from the first frame. */
export async function openO2oDevice(world: World, user: string, rail: string | RegExp, headed = false): Promise<O2oDevice & { web: O2oWeb }> {
  if (okrClient() === 'desktop') return openO2oDesktop(world, user, rail);
  const gate = await startGate(world.env.server);
  const options = webOptions(world.env.server, webClientDir(), world.mediaUrl);
  const bridge = await startWebServer({ ...options, chatServers: parseServerList(gate.address) });
  const browser = await chromium.launch({ headless: !headed });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await installProbes(context);
  await installPlayLog(context);
  const page = await context.newPage();
  await page.goto(observedPageUrl(bridge.url));
  await signInWeb(page, user, world.kind === 'live' ? world.env.password : undefined);
  const status = page.getByTestId('web-status');
  await expect(status).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  const open = async () => {
    const name = typeof rail === 'string' ? new RegExp(`^${rail}\\b`) : rail;
    await page.getByRole('button', { name }).click({ timeout: 30_000 });
  };
  await open();
  const block = async (route: Route) => { await route.abort('internetdisconnected'); };
  const dev: O2oDevice & { web: O2oWeb } = {
    user, context, page, gate, status,
    web: { browser, close: async () => { await browser.close(); await bridge.close(); await gate.close(); } },
    async goOffline() {
      gate.cut();
      await context.route(HTTP_TO_CORE, block);
      await expect(status).not.toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    },
    async goOnline() {
      await context.unroute(HTTP_TO_CORE, block);
      gate.restore();
      return Date.now();
    },
    close: async () => { await dev.web.close(); },
  };
  return dev;
}

/** The same device as the desktop app (OKR_CLIENT=desktop). Its chat socket goes through the gate, and HELLO_OK.media is rewritten to a
 * TCP gate in front of the core, so "offline" cuts both the socket and the main process's HTTP calls, as the route does on the web.
 * A `page.reload()` reloads the window only: the chat process and its connection state live on in the main process. */
async function openO2oDesktop(world: World, user: string, rail: string | RegExp): Promise<O2oDevice & { web: O2oWeb }> {
  const http = await startTcpGate(world.env.coreUrl.replace(/^https?:\/\//, '').replace(/\/$/, ''));
  const gate = await startGate(world.env.server, `http://${http.address}`);
  const { app, page } = await launchApp({ live: { chatServer: gate.address, authUrl: world.env.authUrl } });
  const context = app.context();
  await installProbes(context);
  await installPlayLog(context);
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await signInDesktop(page, user, 45_000);
  const status = page.getByTestId('chat-status');
  await expect(status).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  await reopen(page, rail);
  const dev: O2oDevice & { web: O2oWeb } = {
    user, context, page, gate, status,
    web: { close: async () => { await app.close().catch(() => undefined); await gate.close(); await http.close(); } },
    async goOffline() {
      gate.cut();
      http.cut();
      await expect(status).not.toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    },
    async goOnline() {
      http.restore();
      gate.restore();
      return Date.now();
    },
    close: async () => { await dev.web.close(); },
  };
  return dev;
}

/** Which client a KR4 check measured, for its `measured` text. */
export const o2oClient = (): string => `${process.env.HEADED === '1' ? 'headed' : 'headless'} ${okrClient() === 'desktop' ? 'desktop app' : 'Chromium'}`;

/** Re-opens the conversation after a reload (nothing is selected until the person picks a chat). */
export async function reopen(page: Page, rail: string | RegExp): Promise<void> {
  const name = typeof rail === 'string' ? new RegExp(`^${rail}\\b`) : rail;
  await page.getByRole('button', { name }).click({ timeout: 30_000 });
}

// ---- what played ----

export interface PlayEvent {
  t: number;
  wall: number;
  /** pill: a play wrapper mounted inside a message row's chip (the row text says which message); host: the play surface (a tap's is
   * portalled to the page body, so it names no row; `clip` says tap or big); shown: the surface stopped being hidden (the renderer started). */
  kind: 'pill' | 'host' | 'shown';
  clip: string | null;
  row: string | null;
}
declare global {
  interface Window { __o2oPlays?: PlayEvent[] }
}

/** Logs every play of the page: the wrapper a play mounts in a message's chip (its row text names the message), and the play surface
 * (mounted, then shown), on the page clock and the wall clock. Runs before the app's own scripts. */
export async function installPlayLog(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const log: PlayEvent[] = [];
    window.__o2oPlays = log;
    const push = (kind: PlayEvent['kind'], clip: string | null, row: Element | null) => log.push({ t: performance.now(), wall: Date.now(), kind, clip, row: row?.textContent ?? null });
    const visit = (el: Element) => {
      const wraps = [...(el.matches('.chat-react-lottie') ? [el] : []), ...Array.from(el.querySelectorAll('.chat-react-lottie'))];
      for (const w of wraps) {
        const row = w.closest('[data-testid=chat-message]');
        if (row && w.closest('.chat-react-chip')) push('pill', null, row);
      }
      const hosts = [...(el.matches('[data-testid=reaction-lottie-host]') ? [el] : []), ...Array.from(el.querySelectorAll('[data-testid=reaction-lottie-host]'))];
      for (const h of hosts) {
        push('host', h.getAttribute('data-clip'), h.closest('[data-testid=chat-message]'));
        if (!h.hasAttribute('hidden')) push('shown', h.getAttribute('data-clip'), null);
      }
    };
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes' && r.target instanceof Element && r.target.matches('[data-testid=reaction-lottie-host]') && !r.target.hasAttribute('hidden')) push('shown', r.target.getAttribute('data-clip'), null);
        for (const n of Array.from(r.addedNodes)) if (n instanceof Element) visit(n);
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
  });
}

export const readPlayLog = (page: Page): Promise<PlayEvent[]> => page.evaluate(() => [...(window.__o2oPlays ?? [])]);

// ---- the chips ----

/** The chip's counts of every message row whose text contains `body`, per react key (zero entries dropped). null: no such row. */
export async function chipCounts(page: Page, body: string): Promise<Record<string, number> | null> {
  return page.evaluate((b) => {
    const row = Array.from(document.querySelectorAll('[data-testid=chat-message]')).find((r) => r.textContent?.includes(b));
    if (!row) return null;
    const label = row.querySelector('button.chat-react-chip')?.getAttribute('aria-label') ?? '';
    const out: Record<string, number> = {};
    for (const part of label.replace(/^Reactions: /, '').replace(/, sending$/, '').split(', ')) {
      const m = /^(\S+) (\d+)$/.exec(part);
      if (m && Number(m[2]) > 0) out[m[1]!.toLowerCase()] = Number(m[2]);
    }
    return out;
  }, body);
}

/** Waits inside the page (a MutationObserver, no polling from outside) until the chip of every given message shows exactly these counts.
 * Resolves with the wall-clock ms it first held, or null on a timeout. */
export async function waitForCounts(page: Page, expected: { body: string; counts: Record<string, number> }[], timeoutMs: number): Promise<number | null> {
  return page.evaluate(({ expected: exp, timeoutMs: limit }) => new Promise<number | null>((resolve) => {
    const read = (b: string): Record<string, number> | null => {
      const row = Array.from(document.querySelectorAll('[data-testid=chat-message]')).find((r) => r.textContent?.includes(b));
      if (!row) return null;
      const label = row.querySelector('button.chat-react-chip')?.getAttribute('aria-label') ?? '';
      const out: Record<string, number> = {};
      for (const part of label.replace(/^Reactions: /, '').replace(/, sending$/, '').split(', ')) {
        const m = /^(\S+) (\d+)$/.exec(part);
        if (m && Number(m[2]) > 0) out[m[1]!.toLowerCase()] = Number(m[2]);
      }
      return out;
    };
    const same = (a: Record<string, number>, b: Record<string, number>) => {
      const ka = Object.keys(a).sort();
      const kb = Object.keys(b).sort();
      return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
    };
    const ok = () => exp.every((e) => { const got = read(e.body); return got !== null && same(got, e.counts); });
    const finish = (v: number | null) => { observer.disconnect(); clearTimeout(timer); resolve(v); };
    const observer = new MutationObserver(() => { if (ok()) finish(Date.now()); });
    const timer = setTimeout(() => finish(null), limit);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    if (ok()) finish(Date.now());
  }), { expected, timeoutMs });
}

/** Counts without the zero entries, sorted: comparable with a chip's counts. */
export const plain = (counts: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => (a < b ? -1 : 1)));

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'] as const;
export const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

/** The row text of a body for the play log: a play's `row` contains the body of its message. */
export const playsOn = (log: PlayEvent[], body: string) => log.filter((p) => p.kind === 'pill' && p.row?.includes(body));

// ---- the fake world (developing the specs without the live stack) ----

/** A protocol-v11 fake chat server with one conversation (id 1). Used with OKR_O2O_FAKE=1; nothing it measures is recorded. */
export async function fakeWorld(): Promise<World> {
  const history = new Map([[1, [] as { seq: number; body: string; sender: string }[]]]);
  const fake = fakeServer('cs-okr-o2o', history, { http: true, fanout: true });
  const port = await fake.listen();
  const env: LiveEnv = { server: `127.0.0.1:${port}`, password: 'e2e-password', authUrl: 'http://127.0.0.1:1', coreUrl: fake.httpUrl! };
  return {
    kind: 'fake', env, mediaUrl: fake.httpUrl!,
    addUsers: () => undefined,
    group: async () => ({ conv: 1, rail: /^Conversation 1\b/ }),
    token: async () => 'x',
    truth: async (user, conv, msgs) => new Map(msgs.map((m) => {
      const r = fake.reactions(conv, m);
      const counts: Record<string, number> = {};
      const mine: string[] = [];
      for (const row of r.rows) { counts[row.key] = (counts[row.key] ?? 0) + row.count; if (row.user === user) mine.push(row.key); }
      return [m, { rev: r.rev, counts, mine: mine.sort() }];
    })),
    pulls: () => fake.reactLogCalls.map((c) => ({ ...c })),
    pullBytes: async (user, conv) => {
      const res = await fetch(`${fake.httpUrl}/reacts/log?conv=${conv}&since=0&limit=500`, { headers: { 'x-chat-user': user, 'x-chat-device': 'bytes' } });
      return (await res.text()).length;
    },
    close: () => fake.close(),
  };
}

/** Waits inside the page until `web-status` reads online; resolves with the wall-clock ms (null on a timeout). */
export async function waitOnline(page: Page, timeoutMs: number): Promise<number | null> {
  return page.evaluate((limit) => new Promise<number | null>((resolve) => {
    const state = () => document.querySelector('[data-testid=web-status], [data-testid=chat-status]')?.getAttribute('data-state');
    const finish = (v: number | null) => { observer.disconnect(); clearTimeout(timer); resolve(v); };
    const observer = new MutationObserver(() => { if (state() === 'online') finish(Date.now()); });
    const timer = setTimeout(() => finish(null), limit);
    observer.observe(document.body, { subtree: true, attributes: true, childList: true });
    if (state() === 'online') finish(Date.now());
  }), timeoutMs);
}

/** The page's clock offset to the wall clock: page time = wall - offset. */
export const clockOffset = (page: Page): Promise<number> => page.evaluate(() => Date.now() - performance.now());

// ---- tapping like a person ----

/** One tap of the react `label` on the message whose row contains `body`: the picker bar opens on the bubble, the react is clicked, the bar closed. */
export async function tapReact(page: Page, body: string, label: string): Promise<void> {
  const row = messageRows(page).filter({ hasText: body });
  await openBar(page, row);
  await page.getByRole('menuitem', { name: label, exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Pick a reaction' })).toBeHidden();
}

/** Polls `read` until `ok(value)` holds or `timeoutMs` passes; returns the last value and whether it held. */
export async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, everyMs = 500): Promise<{ value: T; held: boolean }> {
  const stop = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < stop) { await wait(everyMs); value = await read(); }
  return { value, held: ok(value) };
}

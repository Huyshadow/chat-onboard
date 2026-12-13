import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { readRunEvents } from '../../helpers/reaction/pull-trace';
import {
  LIVE_SKIP, WireDevice, accountName, addUsers, createGroup, liveEnv, login, messageWith, okrClient, openBar, openLiveDevice, pause, readPlays,
  runId, startCsProxy, startLiveWeb, barItem, chipOf, statusOf, type CsProxy, type LiveWeb, type WebDevice,
} from './live';

// React asset sync, on the real stack (real Go core + CS + Postgres + media store from `scripts/test-live.sh ui`, real web bridge or the
// packaged desktop app). Nothing is stubbed: a forwarding proxy sits between the clients and the core's HTTP port and only COUNTS (and, where
// a scenario says so, refuses or holds) the real requests; a web device reaches it through the bridge's media base, a desktop device through
// the media base the CS proxy puts in HELLO_OK. Replace and retire are real: `chat reacts load` on a changed manifest, then the device
// syncs again.
//
//   1. clean profile, /reacts and /media refused (the server's HTTP unreachable): the 6 bar reacts draw and animate (bundled), `fire` has no picture.
//   2. server reachable: within 5 s every picker react has a still; a tap on `fire` before its parts arrive (the tap's `center` + `around`,
//      held at the proxy) shows the still (no wait, nothing plays); once the queue is settled a tap animates.
//   3. `fire`'s `center` changes on the server: only that one file is fetched.
//   4. `fire` is retired: gone from the picker, still drawn on an old message in a fresh profile.
//   5. (diagram 2) the catalogue and every lookup answer 503: a key on screen is looked up 5 times, then not again (5 min cooldown).
//   6. (diagram 3) a 503 with Retry-After pauses every download that long; a 404 and bad bytes are asked once (blocked until a new rev);
//      a 500 is tried 5 times, then the part cools down.
//   7. (diagram 4) a saved part's file goes (web: evicted from Cache Storage; desktop: deleted): it is downloaded again.
//   8. (diagram 5) sign-out while a part's GET is held at the proxy: the request is aborted and nothing is saved.
//   9. (diagram 6, desktop) the app starts on a userData folder holding an unknown part file and a temp file: both are deleted.
//  10. (diagram 7, preload) a fresh device that never opens the picker: ~3 s after its first sync it has every part of every builtin
//      the build does not bundle (stills, hovers, tap pairs, long-press pairs), each once.
//  11. (diagram 1, long press) a tap plays the clip; the first long press plays the effect (react.long_press effect_ready,
//      react.effect_play), its effect + activate brought by the preload, or, before it, by the hold (a press held 150 ms asks for that
//      react's pair only, between 150 and 400 ms after press-down; a quick tap asks for nothing).
//  12. the same on a slow network (effect + activate 1.5 s late): the first long press reports effect_ready false and still animates
//      (center big, or the burst); once they are saved the next long press plays the effect.
//   Diagrams 1 and 7 (download on demand, panel prefetch) are scenario 2.
//
// The key events are asserted in the observe NDJSON (react.catalog_synced, react.part_saved, react.part_bundled; react.part_rejected must not appear).
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-asset-sync.spec.ts   (OKR_CLIENT=desktop for the desktop app; the spec starts its own
// observe collector unless the runner already did: CHAT_OBSERVE=1). Needs a build whose bundle holds only the 6 bar reacts (`pnpm assets:reactions`)
// and the manifest at .run/react-manifest/manifest.json (`node scripts/import-reaction-assets.mjs --manifest .run/react-manifest/manifest.json`).

const live = liveEnv();
const MANIFEST = path.resolve('.run/react-manifest/manifest.json');
const BUNDLED = path.resolve('src/renderer/assets/reactions/bundled.json');
const BAR = ['Like', 'Heart', 'Haha', 'Wow', 'Sad', 'Angry'];

/** `at`: when the request reached the proxy (not when it was answered). */
interface Req { at: number; method: string; path: string; status: number }
interface CorePart { media_id: string; sha256: string; bytes: number }
interface CoreReact { react_key: string; rev: number; deleted: boolean; parts: Record<string, CorePart> }
type Ev = Record<string, unknown>;

/** A request the proxy answers itself (`times` left): a status with headers (a 503 with Retry-After, a 404), or the real body with one byte changed. */
interface Rule { match: (route: string) => boolean; times: number; status?: number; headers?: Record<string, string>; corrupt?: boolean; delayMs?: number }

/** A forwarding HTTP proxy in front of the real core: it records every request, can refuse the react catalogue and media (the connection is
 * destroyed, as with the server's HTTP down), can hold the answer of chosen media ids until released (a slow download), can answer chosen
 * requests itself (`answer`, `corrupt`) and records the requests the client gave up on before an answer (`aborted`). */
class CoreProxy {
  readonly requests: Req[] = [];
  readonly aborted: { at: number; path: string }[] = [];
  private readonly rules: Rule[] = [];
  blocked = false;
  private readonly held = new Map<string, { pending: (() => void)[]; releasedAt?: number }>();
  private server!: http.Server;
  url = '';

  static async start(core: string): Promise<CoreProxy> {
    const proxy = new CoreProxy();
    const target = new URL(core);
    proxy.server = http.createServer((req, res) => {
      const got = Date.now();
      const p = req.url ?? '/';
      const route = p.split('?')[0]!;
      const refused = /^\/reacts(\/(?!log\b)[^/]+)?$/.test(route) || route.startsWith('/media/');
      if (proxy.blocked && refused) { req.socket.destroy(); return; }
      res.on('close', () => { if (refused && !res.writableFinished) proxy.aborted.push({ at: Date.now(), path: p }); });
      const mediaId = route.startsWith('/media/') ? route.slice('/media/'.length) : null;
      const rule = proxy.rules.find((r) => r.times > 0 && r.match(route));
      if (rule) rule.times -= 1;
      if (rule?.status !== undefined) {
        proxy.requests.push({ at: got, method: req.method ?? 'GET', path: p, status: rule.status });
        req.resume();
        res.writeHead(rule.status, rule.headers ?? {}).end();
        return;
      }
      if (rule?.corrupt) {
        // The plain body (no gzip), one byte changed: the client's sha256 check must refuse it.
        const headers = { ...req.headers };
        delete headers['accept-encoding'];
        const up = http.request({ host: target.hostname, port: target.port, path: p, method: req.method, headers }, (ur) => {
          const chunks: Buffer[] = [];
          ur.on('data', (c: Buffer) => chunks.push(c));
          ur.on('end', () => {
            const body = Buffer.concat(chunks);
            if (body.length > 0) body[body.length - 1] = body[body.length - 1]! ^ 0xff;
            proxy.requests.push({ at: got, method: req.method ?? 'GET', path: p, status: ur.statusCode ?? 0 });
            res.writeHead(ur.statusCode ?? 502, { ...ur.headers, 'content-length': String(body.length) }).end(body);
          });
        });
        up.on('error', () => res.destroy());
        req.pipe(up);
        return;
      }
      const forward = () => {
        const up = http.request({ host: target.hostname, port: target.port, path: p, method: req.method, headers: req.headers }, (ur) => {
          if (refused) proxy.requests.push({ at: got, method: req.method ?? 'GET', path: p, status: ur.statusCode ?? 0 });
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
        });
        up.on('error', () => res.destroy());
        req.pipe(up);
      };
      if (rule?.delayMs !== undefined) {
        // A slow network: the real answer, this much later.
        setTimeout(forward, rule.delayMs);
        return;
      }
      const hold = mediaId ? proxy.held.get(mediaId) : undefined;
      if (hold && hold.releasedAt === undefined) {
        hold.pending.push(forward);
        // Auto-release at 8 s: the client's own request timeout is 10 s, a held request must not become a failure of its own.
        setTimeout(() => proxy.release(mediaId!), 8_000);
        return;
      }
      forward();
    });
    await new Promise<void>((resolve) => proxy.server.listen(0, '127.0.0.1', resolve));
    proxy.url = `http://127.0.0.1:${(proxy.server.address() as import('node:net').AddressInfo).port}`;
    return proxy;
  }

  /** Holds the answers to GET /media/<id> until `release(id)`. */
  hold(mediaId: string): void { this.held.set(mediaId, { pending: [] }); }
  release(mediaId: string): number | undefined {
    const h = this.held.get(mediaId);
    if (!h || h.releasedAt !== undefined) return h?.releasedAt;
    h.releasedAt = Date.now();
    for (const go of h.pending.splice(0)) go();
    return h.releasedAt;
  }
  releasedAt(mediaId: string): number | undefined { return this.held.get(mediaId)?.releasedAt; }
  /** Requests for `mediaId` waiting in a hold. */
  waiting(mediaId: string): number { return this.held.get(mediaId)?.pending.length ?? 0; }

  /** Answers the next `times` requests whose route matches with `status` (and `headers`) instead of the core. */
  answer(match: RegExp | string, status: number, opts: { times?: number; headers?: Record<string, string> } = {}): void {
    this.rules.push({ match: (r) => (typeof match === 'string' ? r === match : match.test(r)), times: opts.times ?? Infinity, status, ...(opts.headers && { headers: opts.headers }) });
  }
  /** Forwards GET /media/<id> `ms` late (a slow network), every time. */
  slow(mediaId: string, ms: number): void {
    this.rules.push({ match: (r) => r === `/media/${mediaId}`, times: Infinity, delayMs: ms });
  }
  /** Changes one byte of the next `times` answers to GET /media/<id>. */
  corrupt(mediaId: string, times = 1): void {
    this.rules.push({ match: (r) => r === `/media/${mediaId}`, times, corrupt: true });
  }
  /** Drops every `answer` / `corrupt` rule. */
  clearRules(): void { this.rules.splice(0); }

  /** GET /media/<id> requests since `since` (ms) the core answered 200 (or the proxy did, for a corrupted one). */
  mediaIds(since = 0): string[] {
    return this.requests.filter((r) => r.at >= since && r.path.startsWith('/media/') && r.status === 200).map((r) => r.path.slice('/media/'.length));
  }
  /** Every request to `route` since `since`, whatever the answer. */
  tries(route: string, since = 0): Req[] {
    return this.requests.filter((r) => r.at >= since && r.path.split('?')[0] === route);
  }
  close(): Promise<void> { this.server.closeAllConnections(); return new Promise((resolve) => this.server.close(() => resolve())); }
}

/** The catalogue as the core serves it to `user` (the real GET /reacts), for the part ids the spec expects. */
/** `sinceRev` above 0 is a delta: retired reacts are in it too (a first fetch leaves them out). */
async function coreCatalogue(user: string, keys: string[] = [], sinceRev = 0): Promise<CoreReact[]> {
  const token = await login(live!, user, `catalogue-${randomUUID().slice(0, 4)}`);
  const q = `since_rev=${sinceRev}${keys.length ? `&keys=${keys.join(',')}` : ''}`;
  const res = await fetch(`${live!.coreUrl}/reacts?${q}`, { headers: { authorization: `Bearer ${token}`, 'X-Chat-User': user } });
  if (!res.ok) throw new Error(`GET /reacts: ${res.status}`);
  return ((await res.json()) as { reacts: CoreReact[] }).reacts;
}

const bundled = (): Record<string, Record<string, string>> => JSON.parse(fs.readFileSync(BUNDLED, 'utf8')) as Record<string, Record<string, string>>;

/** The parts of `reacts` that a device with this build must download: every part the build does not hold with the same sha256. */
/** The parts opening the full panel prefetches (diagram 7): every still, hover and tap pair. A long press's `effect` / `activate` are on demand. */
const PREFETCHED = new Set(['idle', 'hover', 'center', 'around']);

/**
 * What a device that opened the panel ends up with: every bundled part is counted (at sync, no GET), every prefetched part the build does
 * not hold is fetched, and no long-press part is fetched (`onDemand`: their media ids).
 */
function expectedDownloads(reacts: CoreReact[]): { fetch: Set<string>; total: number; bundledParts: number; onDemand: Set<string> } {
  const b = bundled();
  const fetchIds = new Set<string>();
  const onDemand = new Set<string>();
  let total = 0, bundledParts = 0;
  for (const r of reacts) {
    if (r.deleted) continue;
    for (const [name, p] of Object.entries(r.parts)) {
      if (b[r.react_key]?.[name] === p.sha256) {
        bundledParts += 1;
        total += 1;
      } else if (PREFETCHED.has(name)) {
        fetchIds.add(p.media_id);
        total += 1;
      } else {
        onDemand.add(p.media_id);
      }
    }
  }
  return { fetch: fetchIds, total, bundledParts, onDemand };
}

// ---- the real loader and database ----

const chatBin = () => path.resolve('.run/live/chat');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** `chat reacts load` of a manifest at `file`; returns its log (the loader's react.parts_loaded line is in it). */
function loadReacts(file: string): string {
  const r = spawnSync(chatBin(), ['reacts', 'load', '--media-dir', path.resolve('.run/live/ui-media'), file], { env: process.env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`chat reacts load failed (${r.status}): ${r.stderr.slice(0, 600)}`);
  return `${r.stdout}\n${r.stderr}`;
}

/** A manifest of `fire` only: version 1 retired (as the real replace does) and version 2 with a changed `center`, or both retired. */
function fireManifest(dir: string, mode: 'replace' | 'retire', v2Id: string): string {
  const original = (JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as { reacts: { key: string; id: string; version: number; display_name: string; parts: Record<string, { file: string; sha256: string; bytes: number }> }[] }).reacts.find((r) => r.key === 'fire')!;
  fs.mkdirSync(path.join(dir, 'fire'), { recursive: true });
  for (const p of Object.values(original.parts)) fs.copyFileSync(path.resolve(path.dirname(MANIFEST), p.file), path.join(dir, p.file));
  // A real change of one animation: the same Lottie with another name.
  const centerSrc = JSON.parse(fs.readFileSync(path.join(dir, original.parts.center!.file), 'utf8')) as { nm?: string };
  centerSrc.nm = `${centerSrc.nm ?? 'fire'} (v2)`;
  const changed = Buffer.from(JSON.stringify(centerSrc));
  fs.writeFileSync(path.join(dir, 'fire/center.v2.json'), changed);
  const v2Parts = { ...original.parts, center: { file: 'fire/center.v2.json', sha256: sha(changed), bytes: changed.length } };
  const v2 = { id: v2Id, key: 'fire', version: 2, display_name: original.display_name, parts: v2Parts, ...(mode === 'retire' && { retired: true }) };
  const v1 = { ...original, retired: true };
  const file = path.join(dir, `manifest-${mode}.json`);
  fs.writeFileSync(file, JSON.stringify({ reacts: [v1, v2] }, null, 2));
  return file;
}

/** The live database is exclusive to this runner: put `fire` back to its one published version 1 so the next stack start loads the standard manifest. */
function restoreFire(): void {
  try {
    execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', 'chat_ui_test', '-q', '-c',
      "DELETE FROM reacts WHERE react_key = 'fire' AND asset_version > 1; UPDATE reacts SET status = 'published' WHERE react_key = 'fire' AND asset_version = 1;"],
    { stdio: 'ignore' });
  } catch (e) {
    console.error('could not restore fire to version 1:', (e as Error).message);
  }
}

// ---- the observe collector ----

let ownCollector: ChildProcess | null = null;
async function ensureObserve(): Promise<string> {
  if (process.env.CHAT_OBSERVE !== '1' || !process.env.OKR_RUN_ID) {
    process.env.CHAT_OBSERVE = '1';
    process.env.OKR_RUN_ID = `asset-sync-${runId()}`;
    process.env.CHAT_OBSERVE_PORT = process.env.CHAT_OBSERVE_PORT ?? '7090';
    process.env.CHAT_OBSERVE_URL = process.env.CHAT_OBSERVE_URL ?? `http://127.0.0.1:${process.env.CHAT_OBSERVE_PORT}`;
  }
  const url = process.env.CHAT_OBSERVE_URL ?? `http://127.0.0.1:${process.env.CHAT_OBSERVE_PORT ?? '7090'}`;
  const up = () => fetch(`${url}/metrics`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
  if (!(await up())) {
    ownCollector = spawn('node', ['scripts/observe/collector.mjs'], { env: process.env, stdio: 'ignore' });
    for (let i = 0; i < 50 && !(await up()); i++) await pause(100);
    if (!(await up())) throw new Error('the observe collector did not start');
  }
  return process.env.OKR_RUN_ID!;
}

const wall = (e: Ev) => Number((e.ts_client as { wall?: number } | undefined)?.wall ?? 0);
const eventsOf = (run: string, names: string[], since: number): Ev[] => readRunEvents(run).filter((e) => names.includes(String(e.event)) && wall(e) >= since);
const FLOW = ['react.catalog_synced', 'react.part_saved', 'react.part_bundled', 'react.part_rejected', 'react.part_failed'];
const count = (events: Ev[], name: string) => events.filter((e) => e.event === name).length;

// ---- page helpers ----

const panelOf = (page: Page) => page.getByRole('menu', { name: 'Pick a reaction' });

async function openPanel(page: Page, msg: Locator): Promise<Locator> {
  await openBar(page, msg);
  const menu = panelOf(page);
  if (!(await menu.getByRole('button', { name: 'Fewer reacts' }).isVisible())) await menu.getByRole('button', { name: 'More reacts' }).click();
  await expect(menu.getByRole('button', { name: 'Fewer reacts' })).toBeVisible();
  return menu;
}

/** How many of the picker's icons draw a loaded picture (an <img> with pixels), and which keys are in the picker. */
const readPicker = (menu: Locator) => menu.locator('.chat-frame-cell [data-react-key]').evaluateAll((els) => els.map((el) => {
  const img = el.querySelector('img');
  return { key: el.getAttribute('data-react-key') ?? '', still: !!img && img.complete && img.naturalWidth > 0 };
}));

/** The react icon of `key` inside a message's reaction chip: has it a loaded picture? */
const chipStill = (msg: Locator, key: string) => chipOf(msg).locator(`[data-react-key="${key}"]`).first().evaluate((el) => {
  const img = el.querySelector('img');
  return !!img && img.complete && img.naturalWidth > 0;
}).catch(() => false);

test.describe.configure({ mode: 'serial' });

test.describe('live: react asset sync', () => {
  test.skip(live === null, LIVE_SKIP);
  test.setTimeout(300_000);

  let run = '', obs = '';
  let core: CoreProxy, cs: CsProxy, web: LiveWeb, tom: WireDevice;
  let me = '', conv = 0, title = '';
  let bodies = { old: '', m1: '', m2: '' };
  let device: WebDevice | null = null;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-sync-'));
  const prevMedia = process.env.DESKFLOW_MEDIA_SERVER;

  test.beforeAll(async () => {
    obs = await ensureObserve();
    run = runId();
    core = await CoreProxy.start(live!.coreUrl);
    // A web device reaches the core through the bridge's media base (read from this variable when the bridge starts); a desktop device
    // through HELLO_OK.media, which the CS proxy rewrites to the same forwarding proxy.
    process.env.DESKFLOW_MEDIA_SERVER = core.url;
    cs = await startCsProxy(live!, { media: core.url });
    me = accountName(run, 'me');
    const tomName = accountName(run, 'tom');
    const ann = accountName(run, 'ann');
    addUsers(live!, [me, tomName, ann]);
    title = `Asset sync ${run}`;
    // A group needs three people.
    conv = await createGroup(live!, me, [tomName, ann], title);
    tom = await WireDevice.connect(live!, tomName, `${tomName}-wire`);
    bodies = { old: `old ${run}`, m1: `m1 ${run}`, m2: `m2 ${run}` };
    const old = await tom.send(conv, bodies.old);
    await tom.send(conv, bodies.m1);
    await tom.send(conv, bodies.m2);
    // An old message of someone else carrying `fire`: scenario 4 draws it on a device that never had the react.
    await tom.react(conv, old!.server_id!, 'fire');
    web = await startLiveWeb(live!, cs, process.env.HEADED === '1');
  });

  test.afterAll(async () => {
    restoreFire();
    tom?.close();
    await web?.close();
    await cs?.close();
    await core?.close();
    ownCollector?.kill();
    if (prevMedia === undefined) delete process.env.DESKFLOW_MEDIA_SERVER; else process.env.DESKFLOW_MEDIA_SERVER = prevMedia;
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('1. clean profile, server HTTP refused: the 6 bar reacts draw and animate, fire has no picture', async () => {
    core.blocked = true;
    const since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    const msg = messageWith(dev.page, bodies.m1);
    await expect(msg).toHaveCount(1, { timeout: 30_000 });
    await openBar(dev.page, msg);
    for (const label of BAR) {
      const key = label.toLowerCase();
      await expect.poll(async () => (await readPicker(panelOf(dev.page))).find((r) => r.key === key)?.still, { message: `${key} draws from the bundle`, timeout: 5_000 }).toBe(true);
    }
    // The full panel: the other reacts have no downloaded picture, `fire` shows its glyph (a seeded key) and no <img>.
    const menu = await openPanel(dev.page, msg);
    const rows = await readPicker(menu);
    expect(rows.find((r) => r.key === 'fire'), 'fire is in the picker').toBeDefined();
    expect(rows.find((r) => r.key === 'fire')!.still, 'fire has no picture while the server is unreachable').toBe(false);
    expect(rows.filter((r) => BAR.map((l) => l.toLowerCase()).includes(r.key)).every((r) => r.still)).toBe(true);
    await dev.page.keyboard.press('Escape');
    // A bundled bar react animates: a tap on Like plays its activate clip from the bundle.
    const before = (await readPlays(dev.page)).tap;
    await openBar(dev.page, msg);
    await barItem(msg, 'Like').click();
    await expect.poll(async () => (await readPlays(dev.page)).tap, { message: 'the bundled Like plays', timeout: 5_000 }).toBeGreaterThan(before);
    await pause(1_500);
    const events = eventsOf(obs, FLOW, since);
    expect(count(events, 'react.part_rejected'), 'react.part_rejected must not appear').toBe(0);
    expect(count(events, 'react.part_saved'), 'nothing is downloaded while refused').toBe(0);
    expect(core.mediaIds(since), 'no GET /media was answered').toEqual([]);
    console.log(`[asset-sync ${okrClient()}] S1 ok: bar 6 stills, like tap plays, fire no still; GET /media answered 0; events ${JSON.stringify(Object.fromEntries(FLOW.map((n) => [n, count(events, n)])))}`);
    await dev.context.close().catch(() => undefined);
  });

  test('2. server reachable: stills within 5 s, tap before its parts arrive shows the still and the code-drawn burst, after settled a tap plays the clip', async () => {
    core.blocked = false;
    const cat = await coreCatalogue(me);
    const want = expectedDownloads(cat);
    const fire = cat.find((r) => r.react_key === 'fire')!;
    // What a tap plays on the pill is `around` + `center` (a long press plays `effect` + `activate`): hold the two a tap needs.
    const held = [fire.parts.center!.media_id, fire.parts.around!.media_id];
    for (const id of held) core.hold(id);
    const since = Date.now();
    const mediaSince = Date.now();
    device = await openLiveDevice(web, live!, me, title);
    const dev = device;
    const online = Date.now();
    const msg = messageWith(dev.page, bodies.m2);
    await expect(msg).toHaveCount(1, { timeout: 30_000 });
    const menu = await openPanel(dev.page, msg);
    await expect.poll(async () => {
      const rows = await readPicker(menu);
      return { n: rows.length, missing: rows.filter((r) => !r.still).map((r) => r.key) };
    }, { message: 'every picker react has a still within 5 s', timeout: 5_000 }).toEqual({ n: cat.filter((r) => !r.deleted && r.react_key).length, missing: [] });
    const stillsAfter = Date.now() - online;

    // A tap on fire before its clip arrives: the still at once, no wait; the code-drawn burst plays, the clip does not.
    const countsBefore = await readPlays(dev.page);
    const playsBefore = countsBefore.tap;
    const tapAt = Date.now();
    await menu.getByRole('menuitem', { name: 'Fire', exact: true }).click();
    await expect.poll(() => chipStill(msg, 'fire'), { message: 'the pill shows fire\'s still at once', timeout: 1_500 }).toBe(true);
    const stillAt = Date.now() - tapAt;
    expect(held.map((id) => core.releasedAt(id)), 'the tap came before fire/center and fire/around were delivered').toEqual([undefined, undefined]);
    await pause(800);
    const countsAfter = await readPlays(dev.page);
    expect(countsAfter.tap, 'the clip does not play while the tap\'s parts are missing').toBe(playsBefore);
    expect(countsAfter.fallback, 'the code-drawn burst plays instead').toBeGreaterThan(countsBefore.fallback);
    for (const id of held) core.release(id);

    // Settled: every part is stored (downloaded or counted from the bundle).
    await expect.poll(() => {
      const e = eventsOf(obs, FLOW, since);
      return count(e, 'react.part_saved') + count(e, 'react.part_bundled');
    }, { message: 'the queue settles', timeout: 150_000, intervals: [500] }).toBeGreaterThanOrEqual(want.total);
    // Then the preload (3 s after the first sync) brings the rest, the long-press pairs: every part the build does not hold, once.
    const all = new Set([...want.fetch, ...want.onDemand]);
    await expect.poll(() => new Set(core.mediaIds(mediaSince)).size, { message: 'the preload brings every long-press pair', timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(all.size);
    await pause(1_000);
    const events = eventsOf(obs, FLOW, since);
    const gets = core.mediaIds(mediaSince);
    expect(new Set(gets), 'GET /media asked for exactly the parts the build does not hold').toEqual(all);
    expect(gets.length, 'no part is fetched twice').toBe(new Set(gets).size);
    expect(eventsOf(obs, ['react.prefetch'], since).filter((e) => e.reason === 'preload').length, 'one preload').toBe(1);
    expect(count(events, 'react.part_bundled'), 'the bundled bar parts are counted, not fetched').toBe(want.bundledParts);
    expect(count(events, 'react.catalog_synced')).toBeGreaterThanOrEqual(1);
    expect(count(events, 'react.part_rejected'), 'react.part_rejected must not appear').toBe(0);

    const before = (await readPlays(dev.page)).tap;
    await openBar(dev.page, msg);
    const menu2 = await openPanel(dev.page, msg);
    await menu2.getByRole('menuitem', { name: 'Fire', exact: true }).click();
    await expect.poll(async () => (await readPlays(dev.page)).tap, { message: 'a tap on fire animates once settled', timeout: 5_000 }).toBeGreaterThan(before);
    // The host shows as the play starts, also for one that then fails (a part the worker cannot read): none may fail.
    await pause(1_000);
    expect(dev.errors.filter((e) => e.includes('reaction-anim-failed')), 'every downloaded clip plays (none fails to load)').toEqual([]);
    console.log(`[asset-sync ${okrClient()}] S2 ok: stills ${stillsAfter} ms after online (every one of ${cat.filter((r) => !r.deleted).length} reacts), still at ${stillAt} ms after the tap; GET /media ${gets.length} (expected ${want.fetch.size}), bundled parts ${want.bundledParts}, panel parts ${want.total}, long-press parts from the preload ${want.onDemand.size}; events ${JSON.stringify(Object.fromEntries(FLOW.map((n) => [n, count(events, n)])))}`);
    await dev.page.keyboard.press('Escape');
  });

  test('3. fire/center changes on the server: the preload after the sync fetches only that file, the panel nothing more', async () => {
    const dev = device!;
    const before = await coreCatalogue(me, ['fire']);
    const v2Id = randomUUID();
    const manifest = fireManifest(path.join(scratch, 'replace'), 'replace', v2Id);
    const since = Date.now();
    const log = loadReacts(manifest);
    expect(log, 'the loader reports what it wrote').toContain('react.parts_loaded');
    const after = await coreCatalogue(me, ['fire']);
    const fire = after.find((r) => r.react_key === 'fire' && !r.deleted)!;
    expect(fire.rev, 'the catalogue rev moved').toBeGreaterThan(before.find((r) => r.react_key === 'fire')!.rev);
    const centre = fire.parts.center!.media_id;
    expect(centre).not.toBe(before.find((r) => r.react_key === 'fire')!.parts.center!.media_id);
    // The device syncs again when it is back online. The sync stores the new rev; the preload that follows a sync with changes
    // (3 s later) fetches only the changed center; the still (same bytes) comes back from the file already on the device.
    cs.drop();
    await expect(dev.page.getByTestId(okrClient() === 'desktop' ? 'chat-status' : 'web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await expect.poll(() => count(eventsOf(obs, ['react.catalog_synced', 'react.catalog_sync_failed'], since), 'react.catalog_synced'), { message: 'the device syncs the new rev', timeout: 30_000 }).toBeGreaterThanOrEqual(1)
      .catch((err: unknown) => {
        // What the device asked and what came back, to tell a sync never sent from one that failed.
        console.log(`[asset-sync ${okrClient()}] S3 reconnect: /reacts requests ${JSON.stringify(core.requests.filter((r) => r.at >= since && r.path.startsWith('/reacts')))}; sync failures ${JSON.stringify(eventsOf(obs, ['react.catalog_sync_failed'], since))}`);
        throw err;
      });
    await expect.poll(() => core.mediaIds(since), { message: 'the preload fetches the changed center', timeout: 30_000 }).toContain(centre);
    await pause(3_000);
    expect(core.mediaIds(since), 'only fire/center is fetched').toEqual([centre]);
    expect(eventsOf(obs, ['react.prefetch'], since).filter((e) => e.reason === 'preload').length, 'one preload after the sync').toBe(1);
    // Opening the panel prefetches its parts: everything is on the device now, nothing more is fetched.
    const msg = messageWith(dev.page, bodies.m2);
    const menu = await openPanel(dev.page, msg);
    await pause(3_000);
    expect(core.mediaIds(since), 'the panel fetches nothing more').toEqual([centre]);
    const events = eventsOf(obs, FLOW, since);
    const saved = events.filter((e) => e.event === 'react.part_saved');
    expect(saved.filter((e) => e.skipped_get !== true).map((e) => `${e.key}/${e.part}`)).toEqual(['fire/center']);
    expect(count(events, 'react.part_rejected')).toBe(0);
    // The new center plays (the clip, not the fallback burst).
    const playsBefore = (await readPlays(dev.page)).tap;
    await menu.getByRole('menuitem', { name: 'Fire', exact: true }).click();
    await expect.poll(async () => (await readPlays(dev.page)).tap, { timeout: 5_000 }).toBeGreaterThan(playsBefore);
    console.log(`[asset-sync ${okrClient()}] S3 ok: GET /media ${core.mediaIds(since).length} (fire/center only), saved events ${JSON.stringify(saved.map((e) => `${e.key}/${e.part}${e.skipped_get ? ' (known)' : ''}`))}; loader: ${log.split('\n').find((l) => l.includes('react.parts_loaded'))?.slice(0, 200)}`);
    await dev.page.keyboard.press('Escape');
  });

  test('4. fire retired: gone from the picker, still drawn on an old message in a fresh profile', async () => {
    const dev = device!;
    const manifest = fireManifest(path.join(scratch, 'retire'), 'retire', JSON.parse(fs.readFileSync(path.join(scratch, 'replace/manifest-replace.json'), 'utf8')).reacts[1].id as string);
    loadReacts(manifest);
    cs.drop();
    await expect(dev.page.getByTestId(okrClient() === 'desktop' ? 'chat-status' : 'web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    const msg = messageWith(dev.page, bodies.m2);
    await expect.poll(async () => {
      const m = await openPanel(dev.page, msg);
      const rows = await readPicker(m);
      await dev.page.keyboard.press('Escape');
      return rows.map((r) => r.key).includes('fire');
    }, { message: 'fire leaves the picker', timeout: 30_000, intervals: [1000] }).toBe(false);
    await dev.context.close().catch(() => undefined);
    device = null;

    // A fresh profile: it never had fire, the old message still draws it.
    const since = Date.now();
    const fresh = await openLiveDevice(web, live!, me, title);
    const old = messageWith(fresh.page, bodies.old);
    await expect(old).toHaveCount(1, { timeout: 30_000 });
    await expect.poll(() => chipStill(old, 'fire'), { message: 'the retired fire is drawn on the old message', timeout: 20_000 }).toBe(true);
    const menu = await openPanel(fresh.page, old);
    expect((await readPicker(menu)).map((r) => r.key), 'and it is not in the fresh picker').not.toContain('fire');
    const events = eventsOf(obs, FLOW, since);
    expect(count(events, 'react.part_rejected')).toBe(0);
    console.log(`[asset-sync ${okrClient()}] S4 ok: fire out of the picker, drawn on the old message in a fresh profile; GET /media in the fresh profile ${core.mediaIds(since).length}`);
    await fresh.context.close().catch(() => undefined);
  });

  /** Live reacts the build does not bundle (not `fire`, which scenario 4 retired), by key: their parts are downloaded, so a scenario can fail them. */
  async function spareReacts(n: number): Promise<CoreReact[]> {
    const b = bundled();
    const cat = await coreCatalogue(me);
    const spare = cat.filter((r) => !r.deleted && r.react_key !== 'fire' && !b[r.react_key] && r.parts.idle && r.parts.hover && r.parts.center)
      .sort((x, y) => x.react_key.localeCompare(y.react_key));
    expect(spare.length, `${n} reacts the build does not bundle`).toBeGreaterThanOrEqual(n);
    return spare.slice(0, n);
  }
  const reopen = async (page: Page, msg: Locator): Promise<Locator> => {
    await page.keyboard.press('Escape');
    await pause(400);
    return openPanel(page, msg);
  };

  test('5. a key the device cannot look up: 5 tries, then no request during the cooldown (diagram 2)', async () => {
    core.clearRules();
    // The catalogue page and every by-key lookup answer 503: the fresh device knows no react, every key the panel shows is looked up.
    core.answer('/reacts', 503);
    core.answer(/^\/reacts\/(?!log$)[^/]+$/, 503);
    const since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      const msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      let menu = await openPanel(dev.page, msg);
      const b = bundled();
      const key = (await readPicker(menu)).map((r) => r.key).find((k) => k !== 'fire' && !b[k])!;
      expect(key, 'a panel react the build does not bundle').toBeDefined();
      const route = `/reacts/${key}`;
      // Each opening of the panel asks about every key it shows (its prefetch).
      for (let i = 0; i < 15 && core.tries(route, since).length < 5; i++) menu = await reopen(dev.page, msg);
      await expect.poll(() => core.tries(route, since).length, { message: '5 lookups of the key', timeout: 10_000 }).toBe(5);
      await expect.poll(() => eventsOf(obs, ['react.lookup_cooldown'], since).filter((e) => e.key === key).length, { message: 'react.lookup_cooldown', timeout: 10_000 }).toBe(1);
      for (let i = 0; i < 4; i++) menu = await reopen(dev.page, msg);
      await pause(1_000);
      expect(core.tries(route, since).length, 'no lookup during the cooldown').toBe(5);
      expect(eventsOf(obs, ['react.catalog_sync_failed'], since).length, 'the failed catalogue sync is reported').toBeGreaterThanOrEqual(1);
      console.log(`[asset-sync ${okrClient()}] S5 ok: ${route} tried ${core.tries(route, since).length} times, then cooled down (4 more openings sent nothing)`);
    } finally {
      core.clearRules();
      await dev.context.close().catch(() => undefined);
    }
  });

  test('6. download failures: Retry-After pauses the queue, a 404 and bad bytes are asked once, a 500 gives up after 5 tries (diagram 3)', async () => {
    core.clearRules();
    const [busy, gone, bad, flaky] = await spareReacts(4);
    const ids = { busy: busy!.parts.idle!.media_id, gone: gone!.parts.idle!.media_id, bad: bad!.parts.hover!.media_id, flaky: flaky!.parts.center!.media_id };
    core.answer(`/media/${ids.busy}`, 503, { times: 1, headers: { 'Retry-After': '3' } });
    core.answer(`/media/${ids.gone}`, 404);
    core.corrupt(ids.bad);
    core.answer(`/media/${ids.flaky}`, 500);
    const since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      const msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      let menu = await openPanel(dev.page, msg);

      // Retry-After: the whole queue waits 3 s (+ up to 20 %), and the 503 used no try.
      await expect.poll(() => eventsOf(obs, ['react.queue_backoff'], since).length, { message: 'react.queue_backoff', timeout: 30_000 }).toBe(1);
      const backoff = eventsOf(obs, ['react.queue_backoff'], since)[0]!;
      expect(backoff).toMatchObject({ status: 503, media_id: ids.busy });
      expect(Number(backoff.wait_ms)).toBeGreaterThanOrEqual(3_000);
      expect(Number(backoff.wait_ms)).toBeLessThanOrEqual(3_600);
      const at503 = core.tries(`/media/${ids.busy}`, since)[0]!.at;
      await expect.poll(() => core.tries(`/media/${ids.busy}`, since).length, { message: 'the 503 part is asked again after the pause', timeout: 30_000 }).toBe(2);
      const during = core.requests.filter((r) => r.path.startsWith('/media/') && r.at > at503 + 500 && r.at < at503 + 2_900);
      expect(during, 'no download starts during the Retry-After pause').toEqual([]);

      // A 404 and bad bytes: one request each, never again for this rev.
      await expect.poll(() => core.tries(`/media/${ids.gone}`, since).length, { message: 'the 404 part is asked', timeout: 60_000 }).toBe(1);
      await expect.poll(() => eventsOf(obs, ['react.part_rejected'], since).filter((e) => e.key === bad!.react_key && e.part === 'hover' && e.reason === 'sha256').length,
        { message: 'react.part_rejected (sha256)', timeout: 60_000 }).toBe(1);
      // A 500: 5 tries (waits of a random share of 1, 2, 4, 8 s), then a cooldown.
      await expect.poll(() => core.tries(`/media/${ids.flaky}`, since).length, { message: '5 tries of the 500 part', timeout: 90_000, intervals: [1_000] }).toBe(5);
      await expect.poll(() => eventsOf(obs, ['react.part_failed'], since).filter((e) => e.media_id === ids.flaky && e.gave_up === true).length,
        { message: 'react.part_failed gave_up', timeout: 10_000 }).toBe(1);

      // Asked for again (the panel reopened twice): nothing is sent for the three.
      menu = await reopen(dev.page, msg);
      menu = await reopen(dev.page, msg);
      await pause(3_000);
      expect(core.tries(`/media/${ids.gone}`, since).length, '404: blocked').toBe(1);
      expect(core.tries(`/media/${ids.bad}`, since).length, 'bad bytes: blocked').toBe(1);
      expect(core.tries(`/media/${ids.flaky}`, since).length, '500 x5: cooling down').toBe(5);
      const skipped = eventsOf(obs, ['react.part_skipped'], since).map((e) => String(e.why));
      expect(skipped, 'the queue says why it sent nothing').toEqual(expect.arrayContaining(['blocked', 'cooldown']));
      void menu;
      console.log(`[asset-sync ${okrClient()}] S6 ok: Retry-After ${String(backoff.wait_ms)} ms (no download in it), 404 x${core.tries(`/media/${ids.gone}`, since).length}, bad bytes x${core.tries(`/media/${ids.bad}`, since).length}, 500 x${core.tries(`/media/${ids.flaky}`, since).length} then cooldown; skipped ${JSON.stringify([...new Set(skipped)])}`);
    } finally {
      core.clearRules();
      await dev.context.close().catch(() => undefined);
    }
  });

  test('7. a saved part whose file is gone is downloaded again (diagram 4)', async () => {
    core.clearRules();
    const [react] = await spareReacts(1);
    // Web: the still, evicted from Cache Storage (the page cannot read it). Desktop: a clip, deleted from userData/reacts; a still
    // there is drawn from Chromium's own cache of media://r/<sha256> (immutable), but a clip is read through IPC on every play.
    const name = okrClient() === 'web' ? 'idle' : 'hover';
    const part = react!.parts[name]!;
    let since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      let msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      await openPanel(dev.page, msg);
      await expect.poll(() => eventsOf(obs, ['react.part_saved'], since).filter((e) => e.key === react!.react_key && e.part === name).length,
        { message: `the ${name} part is saved`, timeout: 30_000 }).toBe(1);
      await dev.page.keyboard.press('Escape');
      // The file goes: web, the browser evicts it from Cache Storage; desktop, it is deleted from userData/reacts.
      if (okrClient() === 'web') {
        await dev.page.evaluate(async (sha) => { await (await caches.open('chat-react-parts')).delete(`/react-parts/${sha}`); }, part.sha256);
      } else {
        fs.rmSync(path.join(dev.userDataDir!, 'reacts', part.sha256));
      }
      since = Date.now();
      await dev.page.reload();
      await expect(statusOf(dev.page)).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await dev.page.getByRole('button', { name: new RegExp(`^${title}\\b`) }).click({ timeout: 30_000 });
      msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      const menu = await openPanel(dev.page, msg);
      // A clip is read when it plays: the pointer on the tile plays its hover (the panel's opening plays leave missing parts to the preload).
      if (name === 'hover') await menu.getByRole('menuitem').filter({ has: dev.page.locator(`[data-react-key="${react!.react_key}"]`) }).first().hover();
      await expect.poll(() => core.mediaIds(since).filter((id) => id === part.media_id).length, { message: `the ${name} part is downloaded again`, timeout: 30_000 }).toBe(1);
      await expect.poll(() => eventsOf(obs, ['react.part_file_gone'], since).filter((e) => e.key === react!.react_key && e.part === name).length,
        { message: 'react.part_file_gone', timeout: 15_000 }).toBe(1);
      if (name === 'idle') {
        await expect.poll(async () => (await readPicker(menu)).find((r) => r.key === react!.react_key)?.still, { message: 'and it draws', timeout: 15_000 }).toBe(true);
      } else {
        await expect.poll(() => eventsOf(obs, ['react.part_saved'], since).filter((e) => e.key === react!.react_key && e.part === name).length,
          { message: 'and it is saved again', timeout: 15_000 }).toBe(1);
      }
      console.log(`[asset-sync ${okrClient()}] S7 ok: ${react!.react_key}/${name} removed (${okrClient() === 'web' ? 'Cache Storage' : 'userData/reacts'}), downloaded again`);
    } finally {
      await dev.context.close().catch(() => undefined);
    }
  });

  test('8. sign-out during a download aborts it and saves nothing (diagram 5)', async () => {
    core.clearRules();
    const [react] = await spareReacts(1);
    const held = react!.parts.hover!.media_id;
    core.hold(held);
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      const msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      await openPanel(dev.page, msg);
      await expect.poll(() => core.waiting(held), { message: 'the hover GET is held at the proxy', timeout: 30_000 }).toBe(1);
      const out = Date.now();
      await dev.page.getByRole('button', { name: 'Sign out' }).click();
      await expect(dev.page.getByLabel('Account name')).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => core.aborted.some((a) => a.at >= out && a.path === `/media/${held}`), { message: 'the held GET is aborted', timeout: 10_000 }).toBe(true);
      core.release(held);
      await pause(2_000);
      expect(eventsOf(obs, ['react.part_saved'], out).filter((e) => e.media_id === held), 'nothing saved after sign-out').toEqual([]);
      console.log(`[asset-sync ${okrClient()}] S8 ok: sign-out aborted the held ${react!.react_key}/hover GET; nothing saved`);
    } finally {
      core.release(held);
      await dev.context.close().catch(() => undefined);
    }
  });

  test('10. every part is preloaded after sign-in, before the picker is ever opened (diagram 7)', async () => {
    core.clearRules();
    const b = bundled();
    const cat = await coreCatalogue(me);
    const want = new Set<string>();
    for (const r of cat) {
      if (r.deleted) continue;
      for (const [name, p] of Object.entries(r.parts)) if (b[r.react_key]?.[name] !== p.sha256) want.add(p.media_id);
    }
    // The retired `fire` (scenario 4) is still drawn on the chat's old messages: its still is fetched on demand, not by the preload.
    const fireIdle = (await coreCatalogue(me, [], 1)).find((r) => r.react_key === 'fire')?.parts.idle;
    if (fireIdle && b.fire?.idle !== fireIdle.sha256) want.add(fireIdle.media_id);
    const since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      await expect.poll(() => eventsOf(obs, ['react.prefetch'], since).filter((e) => e.reason === 'preload').length, { message: 'the preload runs', timeout: 30_000 }).toBe(1);
      await expect.poll(() => new Set(core.mediaIds(since)).size, { message: 'every part is fetched', timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(want.size);
      await pause(2_000);
      const gets = core.mediaIds(since);
      expect(new Set(gets), 'exactly the parts the build does not hold').toEqual(want);
      expect(gets.length, 'each once').toBe(new Set(gets).size);
      // How long until every part is on the device: from the first sync, the preload's start, and the last part saved.
      const syncedAt = Math.min(...eventsOf(obs, ['react.catalog_synced'], since).map(wall));
      const preloadAt = wall(eventsOf(obs, ['react.prefetch'], since).find((e) => e.reason === 'preload')!);
      const lastSaved = Math.max(...eventsOf(obs, ['react.part_saved'], since).map(wall));
      console.log(`[asset-sync ${okrClient()}] S10 ok: preload fetched ${gets.length} parts (every non-bundled part, long-press pairs included) before the picker opened; preload started ${preloadAt - syncedAt} ms after the first sync, every part saved ${lastSaved - syncedAt} ms after it (${lastSaved - preloadAt} ms of downloading)`);
    } finally {
      await dev.context.close().catch(() => undefined);
    }
  });

  test('11. a tap, then a long press: a press held 150 ms fetches effect + activate within the hold, the first long press plays the effect', async () => {
    core.clearRules();
    const react = (await spareReacts(10)).find((r) => r.parts.effect && r.parts.activate && r.parts.around)!;
    expect(react, 'a react with a long-press effect').toBeDefined();
    const key = react.react_key;
    const longPress = new Set([react.parts.effect!.media_id, react.parts.activate!.media_id]);
    const otherLongPress = new Set((await coreCatalogue(me)).filter((r) => r.react_key !== key && !r.deleted)
      .flatMap((r) => [r.parts.effect?.media_id, r.parts.activate?.media_id]).filter((id): id is string => !!id));
    const begin = Date.now();
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      const msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      const tile = (menu: Locator) => menu.getByRole('menuitem').filter({ has: dev.page.locator(`[data-react-key="${key}"]`) }).first();
      // Hover first: Playwright waits for the tile to stop moving (the panel pops in), so the press lands on it. Returns press-down time.
      const hold = async (menu: Locator): Promise<number> => {
        await tile(menu).hover();
        await pause(200);
        const at = Date.now();
        await dev.page.mouse.down();
        await pause(700);
        await dev.page.mouse.up();
        return at;
      };
      let menu = await openPanel(dev.page, msg);
      // A tap, once the tap pair is saved: the clip plays.
      await expect.poll(() => eventsOf(obs, ['react.part_saved'], begin).filter((e) => e.key === key && (e.part === 'center' || e.part === 'around')).length,
        { message: 'the tap pair is saved', timeout: 30_000 }).toBe(2);
      const p0 = await readPlays(dev.page);
      const tapAt = Date.now();
      await tile(menu).click();
      await expect.poll(async () => (await readPlays(dev.page)).tap, { message: 'the tap plays the clip', timeout: 5_000 }).toBeGreaterThan(p0.tap);
      await pause(500);

      // The first long press: press-down asks for effect + activate (only those), the 400 ms hold covers their download, the effect plays.
      const since = Date.now();
      menu = await openPanel(dev.page, msg);
      const fetchedBefore = new Set(core.mediaIds(begin).filter((id) => longPress.has(id))).size === 2;
      const down = await hold(menu);
      await expect.poll(() => new Set(core.mediaIds(begin).filter((id) => longPress.has(id))).size, { message: 'effect + activate are fetched', timeout: 30_000 }).toBe(2);
      // The preload (3 s after sign-in) may overlap the tap and the hold: wait for its event (the collector lags) before judging what they asked.
      await expect.poll(() => eventsOf(obs, ['react.prefetch'], begin).filter((e) => e.reason === 'preload').length, { message: 'the preload runs', timeout: 30_000 }).toBe(1);
      const preloadedAt = wall(eventsOf(obs, ['react.prefetch'], begin).find((e) => e.reason === 'preload')!);
      // Before the preload a quick tap asks for no long-press part; after it, they are on the device anyway.
      const tapAsked = core.requests.filter((r) => r.at >= tapAt && r.at < Math.min(since, preloadedAt) && longPress.has(r.path.slice('/media/'.length)));
      expect(tapAsked, 'a quick tap fetches no long-press part').toEqual([]);
      const asked = core.requests.filter((r) => r.at >= since && longPress.has(r.path.slice('/media/'.length))).map((r) => r.at - down);
      if (!fetchedBefore && preloadedAt > down + 400) {
        // The hold asked for them (the preload had not run): after 150 ms, within the 400 ms, and nothing of another react's.
        expect(Math.min(...asked), 'asked after 150 ms of holding (a quick tap asks nothing)').toBeGreaterThanOrEqual(150);
        expect(Math.max(...asked), 'both asked within the hold (from press-down)').toBeLessThan(400);
        expect(core.requests.filter((r) => r.at >= since && r.at < preloadedAt).map((r) => r.path.slice('/media/'.length)).filter((id) => otherLongPress.has(id)), 'no other react\'s long-press part (before the preload)').toEqual([]);
      }
      const saved = eventsOf(obs, ['react.part_saved'], since).filter((e) => e.key === key && (e.part === 'effect' || e.part === 'activate'));
      await expect.poll(() => eventsOf(obs, ['react.long_press'], since).filter((e) => e.react_key === key).map((e) => e.effect_ready), { message: 'react.long_press', timeout: 10_000 }).toEqual([true]);
      await expect.poll(() => eventsOf(obs, ['react.effect_play'], since).filter((e) => e.react_key === key).length, { message: 'the first long press plays the effect', timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      console.log(`[asset-sync ${okrClient()}] S11 ok: ${key}: tap played the clip; effect + activate ${fetchedBefore || preloadedAt <= down + 400 ? 'came with the preload' : `asked by the hold at +${asked.join('/')} ms`}, saved at ${JSON.stringify(saved.map((e) => wall(e) - down))} ms from press-down; the first long press played the effect`);
    } finally {
      await dev.context.close().catch(() => undefined);
    }
  });

  test('12. a long press on a slow network: effect_ready false, it still animates, the next long press plays the effect', async () => {
    core.clearRules();
    const reacts = (await spareReacts(10)).filter((r) => r.parts.effect && r.parts.activate);
    const react = reacts[1] ?? reacts[0]!;
    const key = react.react_key;
    for (const id of [react.parts.effect!.media_id, react.parts.activate!.media_id]) core.slow(id, 1_500);
    const dev = await openLiveDevice(web, live!, me, title);
    try {
      const msg = messageWith(dev.page, bodies.m1);
      await expect(msg).toHaveCount(1, { timeout: 30_000 });
      const tile = (menu: Locator) => menu.getByRole('menuitem').filter({ has: dev.page.locator(`[data-react-key="${key}"]`) }).first();
      const hold = async (menu: Locator) => {
        await tile(menu).hover();
        await pause(200);
        await dev.page.mouse.down();
        await pause(700);
        await dev.page.mouse.up();
      };
      let menu = await openPanel(dev.page, msg);
      await expect.poll(async () => (await readPicker(menu)).find((r) => r.key === key)?.still, { message: 'the tile draws', timeout: 30_000 }).toBe(true);
      const since = Date.now();
      const p0 = await readPlays(dev.page);
      await hold(menu);
      await expect.poll(() => eventsOf(obs, ['react.long_press'], since).filter((e) => e.react_key === key).map((e) => e.effect_ready), { message: 'react.long_press', timeout: 10_000 }).toEqual([false]);
      await expect.poll(async () => { const p = await readPlays(dev.page); return p.big + p.fallback; }, { message: 'it still animates (center big or the burst)', timeout: 5_000 }).toBeGreaterThan(p0.big + p0.fallback);
      expect(eventsOf(obs, ['react.effect_play'], since).filter((e) => e.react_key === key), 'no effect on the first long press').toEqual([]);
      await expect.poll(() => eventsOf(obs, ['react.part_saved'], since).filter((e) => e.key === key && (e.part === 'effect' || e.part === 'activate')).length,
        { message: 'effect + activate arrive late and are saved', timeout: 15_000 }).toBe(2);
      await pause(1_500); // the bar plays out and closes
      const again = Date.now();
      menu = await openPanel(dev.page, msg);
      await hold(menu);
      await expect.poll(() => eventsOf(obs, ['react.effect_play'], again).filter((e) => e.react_key === key).length, { message: 'the next long press plays the effect', timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      console.log(`[asset-sync ${okrClient()}] S12 ok: ${key} on a slow network: first long press effect_ready false and animated without the effect; the next played it`);
    } finally {
      core.clearRules();
      await dev.context.close().catch(() => undefined);
    }
  });

  test('9. desktop start deletes part files no stored react names, and leftover temp files (diagram 6)', async () => {
    test.skip(okrClient() !== 'desktop', 'web keeps parts in Cache Storage and does no cleanup');
    core.clearRules();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'df-ud-clean-'));
    const dir = path.join(userDataDir, 'reacts');
    fs.mkdirSync(dir, { recursive: true });
    const orphan = createHash('sha256').update(randomUUID()).digest('hex');
    const temp = `${orphan}.${randomUUID()}.tmp`;
    fs.writeFileSync(path.join(dir, orphan), 'an old part');
    fs.writeFileSync(path.join(dir, temp), 'half a save');
    const since = Date.now();
    const dev = await openLiveDevice(web, live!, me, title, undefined, { userDataDir });
    try {
      await expect.poll(() => eventsOf(obs, ['react.parts_cleaned'], since).length, { message: 'react.parts_cleaned', timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      const cleaned = eventsOf(obs, ['react.parts_cleaned'], since)[0]!;
      expect(cleaned.temps).toBe(1);
      expect(Number(cleaned.removed)).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(path.join(dir, orphan)), 'the unknown part file is deleted').toBe(false);
      expect(fs.existsSync(path.join(dir, temp)), 'the temp file is deleted').toBe(false);
      console.log(`[asset-sync ${okrClient()}] S9 ok: cleanup removed ${String(cleaned.removed)} part file(s) and ${String(cleaned.temps)} temp file(s)`);
    } finally {
      await dev.context.close().catch(() => undefined);
    }
  });
});

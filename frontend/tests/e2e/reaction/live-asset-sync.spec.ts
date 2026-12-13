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
  runId, startCsProxy, startLiveWeb, barItem, chipOf, type CsProxy, type LiveWeb, type WebDevice,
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
//
// The key events are asserted in the observe NDJSON (react.catalog_synced, react.part_saved, react.part_bundled; react.part_rejected must not appear).
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-asset-sync.spec.ts   (OKR_CLIENT=desktop for the desktop app; the spec starts its own
// observe collector unless the runner already did: CHAT_OBSERVE=1). Needs a build whose bundle holds only the 6 bar reacts (`pnpm assets:reactions`)
// and the manifest at .run/react-manifest/manifest.json (`node scripts/import-reaction-assets.mjs --manifest .run/react-manifest/manifest.json`).

const live = liveEnv();
const MANIFEST = path.resolve('.run/react-manifest/manifest.json');
const BUNDLED = path.resolve('src/renderer/assets/reactions/bundled.json');
const BAR = ['Like', 'Heart', 'Haha', 'Wow', 'Sad', 'Angry'];

interface Req { at: number; method: string; path: string; status: number }
interface CorePart { media_id: string; sha256: string; bytes: number }
interface CoreReact { react_key: string; rev: number; deleted: boolean; parts: Record<string, CorePart> }
type Ev = Record<string, unknown>;

/** A forwarding HTTP proxy in front of the real core: it records every request, can refuse the react catalogue and media (the connection is
 * destroyed, as with the server's HTTP down) and can hold the answer of chosen media ids until released (a slow download). */
class CoreProxy {
  readonly requests: Req[] = [];
  blocked = false;
  private readonly held = new Map<string, { pending: (() => void)[]; releasedAt?: number }>();
  private server!: http.Server;
  url = '';

  static async start(core: string): Promise<CoreProxy> {
    const proxy = new CoreProxy();
    const target = new URL(core);
    proxy.server = http.createServer((req, res) => {
      const p = req.url ?? '/';
      const route = p.split('?')[0]!;
      const refused = /^\/reacts(\/(?!log\b)[^/]+)?$/.test(route) || route.startsWith('/media/');
      if (proxy.blocked && refused) { req.socket.destroy(); return; }
      const mediaId = route.startsWith('/media/') ? route.slice('/media/'.length) : null;
      const forward = () => {
        const up = http.request({ host: target.hostname, port: target.port, path: p, method: req.method, headers: req.headers }, (ur) => {
          if (refused) proxy.requests.push({ at: Date.now(), method: req.method ?? 'GET', path: p, status: ur.statusCode ?? 0 });
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
        });
        up.on('error', () => res.destroy());
        req.pipe(up);
      };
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

  /** GET /media/<id> requests since `since` (ms), each answered 200. */
  mediaIds(since = 0): string[] {
    return this.requests.filter((r) => r.at >= since && r.path.startsWith('/media/')).map((r) => r.path.slice('/media/'.length));
  }
  close(): Promise<void> { this.server.closeAllConnections(); return new Promise((resolve) => this.server.close(() => resolve())); }
}

/** The catalogue as the core serves it to `user` (the real GET /reacts), for the part ids the spec expects. */
async function coreCatalogue(user: string, keys: string[] = []): Promise<CoreReact[]> {
  const token = await login(live!, user, `catalogue-${randomUUID().slice(0, 4)}`);
  const q = `since_rev=0${keys.length ? `&keys=${keys.join(',')}` : ''}`;
  const res = await fetch(`${live!.coreUrl}/reacts?${q}`, { headers: { authorization: `Bearer ${token}`, 'X-Chat-User': user } });
  if (!res.ok) throw new Error(`GET /reacts: ${res.status}`);
  return ((await res.json()) as { reacts: CoreReact[] }).reacts;
}

const bundled = (): Record<string, Record<string, string>> => JSON.parse(fs.readFileSync(BUNDLED, 'utf8')) as Record<string, Record<string, string>>;

/** The parts of `reacts` that a device with this build must download: every part the build does not hold with the same sha256. */
function expectedDownloads(reacts: CoreReact[]): { fetch: Set<string>; total: number; bundledParts: number } {
  const b = bundled();
  const fetchIds = new Set<string>();
  let total = 0, bundledParts = 0;
  for (const r of reacts) {
    if (r.deleted) continue;
    for (const [name, p] of Object.entries(r.parts)) {
      total += 1;
      if (b[r.react_key]?.[name] === p.sha256) bundledParts += 1; else fetchIds.add(p.media_id);
    }
  }
  return { fetch: fetchIds, total, bundledParts };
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
    const events = eventsOf(obs, FLOW, since);
    const gets = core.mediaIds(mediaSince);
    expect(new Set(gets), 'GET /media asked for exactly the parts the build does not hold').toEqual(want.fetch);
    expect(gets.length, 'no part is fetched twice').toBe(new Set(gets).size);
    expect(count(events, 'react.part_bundled'), 'the bundled bar parts are counted, not fetched').toBe(want.bundledParts);
    expect(count(events, 'react.catalog_synced')).toBeGreaterThanOrEqual(1);
    expect(count(events, 'react.part_rejected'), 'react.part_rejected must not appear').toBe(0);

    const before = (await readPlays(dev.page)).tap;
    await openBar(dev.page, msg);
    const menu2 = await openPanel(dev.page, msg);
    await menu2.getByRole('menuitem', { name: 'Fire', exact: true }).click();
    await expect.poll(async () => (await readPlays(dev.page)).tap, { message: 'a tap on fire animates once settled', timeout: 5_000 }).toBeGreaterThan(before);
    console.log(`[asset-sync ${okrClient()}] S2 ok: stills ${stillsAfter} ms after online (every one of ${cat.filter((r) => !r.deleted).length} reacts), still at ${stillAt} ms after the tap; GET /media ${gets.length} (expected ${want.fetch.size}), bundled parts ${want.bundledParts}, total parts ${want.total}; events ${JSON.stringify(Object.fromEntries(FLOW.map((n) => [n, count(events, n)])))}`);
    await dev.page.keyboard.press('Escape');
  });

  test('3. fire/center changes on the server: only that file is fetched', async () => {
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
    // The device syncs again when it is back online.
    cs.drop();
    await expect(dev.page.getByTestId(okrClient() === 'desktop' ? 'chat-status' : 'web-status')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
    await expect.poll(() => core.mediaIds(since), { message: 'the changed center is fetched', timeout: 30_000 }).toContain(centre);
    await expect.poll(() => count(eventsOf(obs, ['react.part_saved'], since), 'react.part_saved'), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await pause(3_000);
    expect(core.mediaIds(since), 'only fire/center is fetched').toEqual([centre]);
    const events = eventsOf(obs, FLOW, since);
    const saved = events.filter((e) => e.event === 'react.part_saved');
    expect(saved.filter((e) => e.skipped_get !== true).map((e) => `${e.key}/${e.part}`)).toEqual(['fire/center']);
    expect(events.some((e) => e.event === 'react.catalog_synced' && e.queued === 1), 'the sync queued the one changed part').toBe(true);
    expect(count(events, 'react.part_rejected')).toBe(0);
    // The new center plays.
    const msg = messageWith(dev.page, bodies.m2);
    const playsBefore = (await readPlays(dev.page)).tap;
    const menu = await openPanel(dev.page, msg);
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
});

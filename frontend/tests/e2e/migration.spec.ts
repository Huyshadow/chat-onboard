import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { FrameType } from '../../src/chat/frame';
import { fakeServer } from '../helpers/fake-cs';
import { dbPid, hiddenWindows, hiddenWindowUrls, launchApp, type DesktopWindow } from './helpers';
import { bodyOf, LEGACY_USER, serverHistory, writeLegacyStore, type LegacyStoreSpec } from './legacy-fixture';

type LogLine = { event: string } & Record<string, unknown>;

const LARGE: LegacyStoreSpec = { perConversation: [7_000, 7_000, 6_000] };
const HUGE: LegacyStoreSpec = { perConversation: [50_000, 50_000, 50_000] };
const SMALL: LegacyStoreSpec = { perConversation: [100, 100, 100] };
const SETTLE_MS = 60_000;

let startedAt = '';
let logDir: string | null = null;

async function launch(userDataDir?: string) {
  const launched = await launchApp(userDataDir === undefined ? {} : { userDataDir });
  logDir ??= await launched.app.evaluate(({ app }) => app.getPath('logs'));
  return launched;
}

// The log directory is shared by every run on this machine, so a test reads only the lines written since it began.
// The sink rotates at 5 MB; lines written before a rotation in the middle of a test sit in main.log.1.
async function logsOf(): Promise<LogLine[]> {
  const read = (name: string) => (logDir ? readFile(path.join(logDir, name), 'utf8').catch(() => '') : Promise.resolve(''));
  const text = (await read('main.log.1')) + (await read('main.log'));
  const lines: LogLine[] = [];
  for (const raw of text.split('\n')) {
    try {
      const line = JSON.parse(raw) as LogLine & { ts?: string };
      if (typeof line.ts === 'string' && line.ts >= startedAt) lines.push(line);
    } catch {
      // Non-JSON noise.
    }
  }
  return lines;
}

async function seeded(spec: LegacyStoreSpec) {
  const server = fakeServer('cs-1', serverHistory(spec));
  const port = await server.listen();
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'df-e2e-migrate-'));
  const { chatDir } = await writeLegacyStore(userDataDir, `localhost:${port}`, spec);
  return { server, port, userDataDir, chatDir };
}

const status = (page: Page) =>
  page.evaluate(async () => {
    const r = await (window as unknown as DesktopWindow).desktop.chat.status();
    return r.ok ? r.data : null;
  });

const stateOf = async (page: Page) => (await status(page))?.state ?? null;

async function untilOnline(page: Page) {
  await expect.poll(() => stateOf(page), { timeout: SETTLE_MS, intervals: [100, 250, 500] }).toBe('online');
}

// Real progress: some lines are consumed and not all, so the window is past migrate:begin and before the last batch.
async function untilMidRun(page: Page) {
  await expect
    .poll(
      async () => {
        const s = await status(page);
        return s !== null && s.state === 'migrating' && s.migration !== null && s.migration.done > 0 && s.migration.done < s.migration.total;
      },
      { timeout: SETTLE_MS, intervals: [10, 25, 50] },
    )
    .toBe(true);
}

const brokeredTo = (lines: LogLine[], target: string) => lines.filter((l) => l.event === 'port.brokered' && l.link === 'dalPort' && l.target === target).length;

async function untilHiddenWindow(app: ElectronApplication): Promise<{ id: number; url: string }> {
  let found: { id: number; url: string } | undefined;
  await expect
    .poll(async () => (found = (await hiddenWindows(app))[0]) !== undefined, { timeout: SETTLE_MS, intervals: [10, 25, 50] })
    .toBe(true);
  return found!;
}

async function listAll(page: Page, convId: number): Promise<{ seq: number | null; body: string }[]> {
  const all = await page.evaluate(async (id) => {
    const desktop = (window as unknown as DesktopWindow).desktop;
    const out: { seq: number | null; body: string }[] = [];
    let before: number | undefined;
    for (;;) {
      const r = await desktop.chat.messages({ convId: id, limit: 200, ...(before === undefined ? {} : { beforeSeq: before }) });
      if (!r.ok) throw new Error(r.error.code);
      for (const m of r.data.messages) out.push({ seq: m.seq, body: m.body });
      const seqs = r.data.messages.flatMap((m) => (m.seq === null ? [] : [m.seq]));
      if (!r.data.hasMore || seqs.length === 0) return out;
      before = Math.min(...seqs);
    }
  }, convId);
  return all.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
}

async function expectHistoryOnce(page: Page, spec: LegacyStoreSpec, extra: Record<number, string[]> = {}) {
  for (const [index, count] of spec.perConversation.entries()) {
    const convId = index + 1;
    const listed = await listAll(page, convId);
    const sent = extra[convId] ?? [];
    expect(listed.map((m) => m.seq)).toEqual(Array.from({ length: count + sent.length }, (_, i) => i + 1));
    expect(listed.slice(0, count).map((m) => m.body)).toEqual(Array.from({ length: count }, (_, i) => bodyOf(convId, i + 1)));
    expect(listed.slice(count).map((m) => m.body)).toEqual(sent);
  }
}

const chatSettings = async (userDataDir: string) => {
  const file = JSON.parse(await readFile(path.join(userDataDir, 'settings.json'), 'utf8')) as { chat: { migrateFullyDone?: boolean } | null };
  return file.chat;
};

const names = (dir: string) => readdir(dir).catch(() => [] as string[]);
const legacyNames = (all: string[]) => all.filter((n) => /^conv-\d+\.jsonl$/.test(n) || n === 'state.json');

async function exited(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => proc.once('exit', () => resolve()));
}

test.describe('legacy chat store migration', () => {
  test.beforeEach(() => {
    test.setTimeout(120_000);
    startedAt = new Date().toISOString();
  });

  test('a seeded legacy store migrates on launch: every parsed message listed, torn line absent, outbox sent once, files archived, flag set', async () => {
    const spec: LegacyStoreSpec = {
      perConversation: [400, 400, 400],
      tornIn: 2,
      outbox: [{ clientMsgId: '1700000000000001', convId: 1, body: 'queued in the old outbox', ts: 1_700_000_000_000 }],
    };
    const { server, userDataDir, chatDir } = await seeded(spec);
    const { app, page } = await launch(userDataDir);

    await untilOnline(page);
    await expectHistoryOnce(page, spec, { 1: ['queued in the old outbox'] });
    const second = await listAll(page, 2);
    expect(second.some((m) => m.seq === 401)).toBe(false);

    await expect
      .poll(() => server.received.filter((f) => f.type === FrameType.Send && f.payload.body === 'queued in the old outbox').length)
      .toBe(1);
    await expect.poll(async () => (await chatSettings(userDataDir))?.migrateFullyDone, { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => legacyNames(await names(chatDir)), { timeout: 10_000 }).toEqual([]);
    expect((await names(path.join(chatDir, 'legacy'))).sort()).toEqual(['conv-1.jsonl', 'conv-2.jsonl', 'conv-3.jsonl', 'state.json']);
    expect(await names(chatDir)).toEqual(expect.arrayContaining(['chat.db', 'key.bin', 'legacy']));
    expect(server.received.filter((f) => f.type === FrameType.Send)).toHaveLength(1);

    await app.close();
    await server.close();
  });

  test('a hidden sqlite window exists while migrating and is gone afterwards; the main window\'s dal port goes to it, then to the DB', async () => {
    const { server, userDataDir } = await seeded(LARGE);
    const { app, page } = await launch(userDataDir);

    const window = await untilHiddenWindow(app);
    expect(window.url.endsWith('/sqlite.html')).toBe(true);
    await expect.poll(async () => (await hiddenWindowUrls(app)).length, { timeout: SETTLE_MS }).toBe(0);
    await untilOnline(page);
    expect(await hiddenWindowUrls(app)).toEqual([]);

    await expect
      .poll(async () => (await logsOf()).filter((l) => l.event === 'port.brokered' && l.link === 'dalPort').map((l) => l.target), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(['sqliteWindow', 'db']));
    const targets = (await logsOf()).filter((l) => l.event === 'port.brokered' && l.link === 'dalPort').map((l) => l.target);
    expect(targets.indexOf('sqliteWindow')).toBeLessThan(targets.lastIndexOf('db'));

    await app.close();
    await server.close();
  });

  test('reads answer through the hidden window for as long as it runs', async () => {
    const { server, userDataDir } = await seeded(HUGE);
    const { app, page } = await launch(userDataDir);

    await untilHiddenWindow(app);
    await expect.poll(async () => brokeredTo(await logsOf(), 'sqliteWindow'), { timeout: SETTLE_MS, intervals: [10, 25, 50] }).toBeGreaterThan(0);
    await untilMidRun(page);

    let answered = 0;
    let refused = 0;
    let mostConversations = 0;
    let mostRows = 0;
    let stateAfterFirst: string | null = null;
    while ((await hiddenWindows(app)).length > 0) {
      const seen = await page.evaluate(async () => {
        const desktop = (window as unknown as DesktopWindow).desktop;
        const conversations = await desktop.chat.conversations();
        const messages = await desktop.chat.messages({ convId: 1, limit: 50 });
        return { ok: conversations.ok && messages.ok, conversations: conversations.ok ? conversations.data.items.length : 0, rows: messages.ok ? messages.data.messages.length : 0 };
      });
      if (seen.ok) answered += 1;
      else refused += 1;
      mostConversations = Math.max(mostConversations, seen.conversations);
      mostRows = Math.max(mostRows, seen.rows);
      stateAfterFirst ??= await stateOf(page);
    }
    expect(stateAfterFirst).toBe('migrating');
    expect(refused).toBe(0);
    expect(answered).toBeGreaterThan(0);
    expect(mostConversations).toBeGreaterThan(0);
    expect(mostRows).toBeGreaterThan(0);

    await untilOnline(page);
    const list = await page.evaluate(() => (window as unknown as DesktopWindow).desktop.chat.conversations());
    expect(list.ok && list.data.items.map((c) => c.convId)).toEqual([1, 2, 3]);

    await app.close();
    await server.close();
  });

  test('a relaunch after a completed migration never creates the hidden window, and history still lists', async () => {
    const { server, userDataDir } = await seeded(SMALL);
    const first = await launch(userDataDir);
    await untilOnline(first.page);
    await expect.poll(async () => (await chatSettings(userDataDir))?.migrateFullyDone, { timeout: 10_000 }).toBe(true);
    await first.app.close();
    const startedOnce = (await logsOf()).filter((l) => l.event === 'migration.window_started').length;
    expect(startedOnce).toBe(1);

    const second = await launch(userDataDir);
    await untilOnline(second.page);
    await expectHistoryOnce(second.page, SMALL);
    expect(await hiddenWindowUrls(second.app)).toEqual([]);
    expect((await logsOf()).filter((l) => l.event === 'migration.window_started')).toHaveLength(1);

    await second.app.close();
    await server.close();
  });

  test('a fresh sign-in with no legacy files never creates the hidden window and sets the flag', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]));
    const port = await server.listen();
    const { app, page, userDataDir } = await launch();

    await page.getByLabel('Name').fill(LEGACY_USER);
    await page.getByLabel('Server').fill(`localhost:${port}`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
    await expect.poll(async () => (await chatSettings(userDataDir))?.migrateFullyDone, { timeout: 10_000 }).toBe(true);
    expect(await hiddenWindowUrls(app)).toEqual([]);
    expect((await logsOf()).filter((l) => l.event === 'migration.window_started')).toEqual([]);

    await app.close();
    await server.close();
  });

  test('a crashed hidden window is replaced, the migration completes, and each message is listed exactly once', async () => {
    const { server, userDataDir } = await seeded(HUGE);
    const { app, page } = await launch(userDataDir);

    await untilMidRun(page);
    const first = await untilHiddenWindow(app);
    await app.evaluate(({ webContents }, id) => webContents.fromId(id)?.forcefullyCrashRenderer(), first.id);
    await expect
      .poll(async () => (await hiddenWindows(app)).some((w) => w.id !== first.id), { timeout: 30_000, intervals: [25, 50, 100] })
      .toBe(true);

    await untilOnline(page);
    expect(await hiddenWindowUrls(app)).toEqual([]);
    await expectHistoryOnce(page, HUGE);
    const lines = await logsOf();
    expect(lines.some((l) => l.event === 'migration.window_restart')).toBe(true);
    expect(lines.filter((l) => l.event === 'legacy.archived')).toHaveLength(1);

    await app.close();
    await server.close();
  });

  test('quitting mid-migration leaves the files in place; the next launch migrates from the top and archives once', async () => {
    const { server, userDataDir, chatDir } = await seeded(HUGE);
    const one = await launch(userDataDir);

    await untilMidRun(one.page);
    const gone = exited(one.app);
    await one.app.evaluate(({ app }) => app.quit()).catch(() => undefined);
    await gone;
    expect(legacyNames(await names(chatDir))).toEqual(['conv-1.jsonl', 'conv-2.jsonl', 'conv-3.jsonl', 'state.json']);
    expect(await names(path.join(chatDir, 'legacy'))).toEqual([]);
    expect((await chatSettings(userDataDir))?.migrateFullyDone).toBeUndefined();

    const two = await launch(userDataDir);
    await untilOnline(two.page);
    await expectHistoryOnce(two.page, HUGE);
    await expect.poll(async () => legacyNames(await names(chatDir)), { timeout: 10_000 }).toEqual([]);
    expect((await names(path.join(chatDir, 'legacy'))).sort()).toEqual(['conv-1.jsonl', 'conv-2.jsonl', 'conv-3.jsonl', 'state.json']);
    expect((await logsOf()).filter((l) => l.event === 'legacy.archived')).toHaveLength(1);
    expect((await chatSettings(userDataDir))?.migrateFullyDone).toBe(true);

    await two.app.close();
    await server.close();
  });

  test('signing out mid-migration closes the hidden window, leaves the legacy files, and leaves the flag unset', async () => {
    const { server, userDataDir, chatDir } = await seeded(HUGE);
    const { app, page } = await launch(userDataDir);

    await untilMidRun(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByLabel('Name')).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await hiddenWindowUrls(app)).length, { timeout: 15_000 }).toBe(0);
    await expect.poll(() => dbPid(app), { timeout: 10_000 }).toBeNull();

    expect(legacyNames(await names(chatDir)).sort()).toEqual(['conv-1.jsonl', 'conv-2.jsonl', 'conv-3.jsonl', 'state.json']);
    expect(await names(path.join(chatDir, 'legacy'))).toEqual([]);
    await expect.poll(() => chatSettings(userDataDir), { timeout: 10_000 }).toBeNull();
    expect(await hiddenWindowUrls(app)).toEqual([]);

    await app.close();
    await server.close();
  });

  test('no port object reaches page JS in the main window or the hidden window', async () => {
    const { server, userDataDir } = await seeded(HUGE);
    const { app, page } = await launch(userDataDir);
    await app.evaluate(({ app: electronApp }) => {
      type Probe = { hooked: number; ports: number; desktop: string[] };
      const probe: Probe = { hooked: 0, ports: 0, desktop: [] };
      (globalThis as { __probe?: Probe }).__probe = probe;
      electronApp.on('web-contents-created', (_event, wc) => {
        // The page reports through the console, so what it saw survives the window being destroyed.
        wc.on('console-message', (details: unknown, _level: unknown, text: unknown) => {
          const message = typeof details === 'object' && details !== null && 'message' in details ? String(details.message) : String(text);
          const [tag, value = ''] = message.split(' ');
          if (tag === '__probe_ready__') {
            probe.hooked += 1;
            probe.desktop.push(value);
          }
          if (tag === '__probe_ports__') probe.ports += Number(value);
        });
        wc.on('dom-ready', () => {
          if (!wc.getURL().endsWith('/sqlite.html')) return;
          void wc.executeJavaScript(
            "window.addEventListener('message', (e) => { if (e.ports.length > 0) console.log('__probe_ports__ ' + e.ports.length); }); console.log('__probe_ready__ ' + typeof window.desktop);",
          );
        });
      });
    });
    const probeOf = () => app.evaluate(() => (globalThis as { __probe?: { hooked: number; ports: number; desktop: string[] } }).__probe ?? null);

    // Installed while migrating, so the later re-broker of this window's dalPort to the DB is still ahead of it.
    await untilMidRun(page);
    await page.evaluate(() => {
      const w = window as unknown as { __portsSeen: number };
      w.__portsSeen = 0;
      window.addEventListener('message', (e) => (w.__portsSeen += e.ports.length));
    });

    // The window running now predates the hook; its replacement is the one the hook watches from dom-ready until it is destroyed.
    const first = await untilHiddenWindow(app);
    const hookedBefore = (await probeOf())?.hooked ?? 0;
    const brokeredBefore = brokeredTo(await logsOf(), 'sqliteWindow');
    await app.evaluate(({ webContents }, id) => webContents.fromId(id)?.forcefullyCrashRenderer(), first.id);
    await expect.poll(async () => (await probeOf())?.hooked ?? 0, { timeout: 30_000, intervals: [25, 50, 100] }).toBeGreaterThan(hookedBefore);
    await expect.poll(async () => (await logsOf()).filter((l) => l.event === 'migration.window_started').length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

    await untilOnline(page);
    await expect.poll(async () => (await hiddenWindowUrls(app)).length, { timeout: 15_000 }).toBe(0);
    const probe = await probeOf();
    expect(probe?.ports).toBe(0);
    expect(probe?.desktop).toEqual(probe?.desktop.map(() => 'undefined'));

    expect(brokeredTo(await logsOf(), 'sqliteWindow')).toBeGreaterThan(brokeredBefore);
    await expect.poll(async () => brokeredTo(await logsOf(), 'db'), { timeout: 15_000 }).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as unknown as { __portsSeen: number }).__portsSeen)).toBe(0);

    await app.close();
    await server.close();
  });
});


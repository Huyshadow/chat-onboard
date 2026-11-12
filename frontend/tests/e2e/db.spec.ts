import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { FrameType } from '../../src/chat/adapters/server/frame';
import { fakeServer } from '../helpers/fake-cs';
import { chatPid, collectLogs, dbPid, launchApp, signInDesktop, type DesktopWindow } from './helpers';

type Pids = (app: ElectronApplication) => Promise<number | null>;

// Shipped v3 DDL (as in tests/unit/db/db-schema-v4.test.ts); rows are copied back from the v4 tables. drafts, conv_state and ids are shared.
const TO_V3 = `BEGIN;
CREATE TABLE messages_v3 (conv_id INTEGER NOT NULL, seq INTEGER NOT NULL, server_msg_id TEXT NOT NULL, sender TEXT NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, attachment_enc BLOB, media_id TEXT, client_msg_id TEXT, PRIMARY KEY (conv_id, seq)) WITHOUT ROWID;
INSERT INTO messages_v3 SELECT conv_id, message_seq, server_msg_id, sender_user_id, body_enc, created_at, attachment_enc, media_id, client_msg_id FROM messages WHERE state = 'acked';
CREATE TABLE outbox (client_msg_id TEXT PRIMARY KEY, conv_id INTEGER NOT NULL, body_enc BLOB NOT NULL, ts REAL NOT NULL, state TEXT NOT NULL, attachment_enc BLOB, media_id TEXT, position INTEGER NOT NULL);
INSERT INTO outbox SELECT op_id, conv_id, body_enc, ts, state, attachment_enc, media_id, position FROM client_outbox WHERE kind = 'send';
DROP TABLE messages; DROP TABLE client_outbox; DROP TABLE conversations; DROP TABLE read_state;
DROP TABLE conversation_members; DROP TABLE message_reactions; DROP TABLE sync_cursors; DROP TABLE user_sync_cursor;
ALTER TABLE messages_v3 RENAME TO messages;
CREATE INDEX messages_media ON messages (media_id) WHERE media_id IS NOT NULL;
CREATE INDEX messages_search_order ON messages (ts DESC, conv_id DESC, seq DESC);
PRAGMA user_version = 3;
COMMIT;`;

async function signIn(page: Page, user = 'bob', conversation = 1) {
  await signInDesktop(page, user);
  await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
  await page.getByRole('button', { name: new RegExp(`Conversation ${conversation}`) }).click();
}

async function sendAndSettle(page: Page, text: string) {
  const message = page.getByLabel('Message', { exact: true });
  await message.fill(text);
  await message.press('Enter');
  await expect(page.getByTestId('chat-message').last()).toContainText(text);
  await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');
}

async function killAndAwaitReplacement(app: ElectronApplication, pidOf: Pids): Promise<number> {
  const old = await pidOf(app);
  expect(old).not.toBeNull();
  process.kill(old!, 'SIGKILL');
  await expect.poll(async () => {
    const now = await pidOf(app);
    return now !== null && now !== old;
  }, { timeout: 15_000 }).toBe(true);
  return (await pidOf(app))!;
}

const conversations = (page: Page) => page.evaluate(() => (window as unknown as DesktopWindow).desktop.chat.conversations());
const messages = (page: Page, convId: number) =>
  page.evaluate((id) => (window as unknown as DesktopWindow).desktop.chat.messages({ convId: id, limit: 50 }), convId);

const listed = (page: Page) => page.getByTestId('chat-message').allTextContents();

async function identityDir(userDataDir: string): Promise<string> {
  const root = path.join(userDataDir, 'chat');
  const entries = await readdir(root);
  expect(entries).toHaveLength(1);
  return path.join(root, entries[0]!);
}

test.describe('DB process', () => {
  test('a supported SQLite profile preserves history, queued sends and drafts through relaunch and leaves old files untouched', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'existing encrypted history' }]]]);
    const first = fakeServer('cs-1', history);
    const port = await first.listen();
    const one = await launchApp({ chatPort: port });
    let active = one.app;
    let server = first;
    try {
      await signIn(one.page);
      await expect(one.page.getByTestId('chat-message')).toContainText(['existing encrypted history']);
      await first.close();
      await expect(one.page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
      const queued = await one.page.evaluate(() => (window as unknown as DesktopWindow).desktop.chat.send({ convId: 1, body: 'durable queued send', requestKey: '99999999-0000-4000-8000-000000000001' }));
      expect(queued.ok).toBe(true);
      await one.page.getByLabel('Message', { exact: true }).fill('current SQLite draft');
      expect(await one.page.evaluate(() => (window as unknown as DesktopWindow).desktop.chat.saveDraft({ convId: 1, text: 'current SQLite draft' }))).toMatchObject({ ok: true, data: { saved: true } });
      // The composer saves to IndexedDB after a debounce; the SQLite save above
      // is a separate contract. Wait for its actual commit before quitting.
      await expect.poll(() => one.page.evaluate(() => new Promise<string[]>((resolve, reject) => {
        const request = indexedDB.open('deskflow-chat');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('drafts', 'readonly');
          const rows = tx.objectStore('drafts').getAll();
          tx.oncomplete = () => { db.close(); resolve((rows.result as { text: string }[]).map((row) => row.text)); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      }))).toEqual(['current SQLite draft']);
      const dir = await identityDir(one.userDataDir);
      await one.app.close();
      // Rebuild the real encrypted profile as a genuine v3 file (same rows and ciphertexts) to exercise the v3 → v4 upgrade.
      const raw = new DatabaseSync(path.join(dir, 'chat.db'));
      try {
        raw.exec(TO_V3);
        expect(raw.prepare('SELECT conv_id, seq FROM messages').all()).toEqual([{ conv_id: 1, seq: 1 }]);
        expect(raw.prepare('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 1 });
      } finally { raw.close(); }
      const oldState = '{"version":3,"convs":{},"outbox":[],"lastClientId":0,"recentRequests":[]}';
      const oldHistory = '{"convId":1,"seq":1,"body":"old source stays alone"}\n';
      await writeFile(path.join(dir, 'state.json'), oldState);
      await writeFile(path.join(dir, 'conv-1.jsonl'), oldHistory);
      const two = await launchApp({ userDataDir: one.userDataDir, chatPort: port }); active = two.app;
      await expect.poll(async () => {
        const r = await messages(two.page, 1);
        return r.ok ? r.data.messages.map((m) => [m.body, m.state]) : null;
      }).toEqual([['existing encrypted history', 'sent'], ['durable queued send', 'pending']]);
      expect(await two.page.evaluate(() => (window as unknown as DesktopWindow).desktop.chat.loadDraft({ convId: 1 }))).toMatchObject({ ok: true, data: { text: 'current SQLite draft' } });
      server = fakeServer('cs-2', history); await server.listen(port);
      await expect(two.page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
      await two.page.getByRole('button', { name: /Conversation 1/ }).click();
      await expect(two.page.getByLabel('Message', { exact: true })).toHaveValue('current SQLite draft');
      await expect.poll(() => history.get(1)!.filter((m) => m.body === 'durable queued send').length).toBe(1);
      await sendAndSettle(two.page, 'send after relaunch');
      expect(await readFile(path.join(dir, 'state.json'), 'utf8')).toBe(oldState);
      expect(await readFile(path.join(dir, 'conv-1.jsonl'), 'utf8')).toBe(oldHistory);
      const settings = JSON.parse(await readFile(path.join(one.userDataDir, 'settings.json'), 'utf8'));
      expect(settings.version).toBe(7);
      const upgraded = new DatabaseSync(path.join(dir, 'chat.db'));
      try {
        expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
        expect(upgraded.prepare("SELECT state FROM messages WHERE local_id = 'm:1:1'").get()).toEqual({ state: 'acked' });
      } finally { upgraded.close(); }
    } finally {
      await active.close().catch(() => {});
      await server.close();
    }
  });

  test('DeskFlow DB is its own process once signed in and is gone after sign-out', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]));
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    expect(await dbPid(app)).toBeNull();
    await signIn(page);
    expect(await dbPid(app)).not.toBeNull();
    expect(await dbPid(app)).not.toBe(await chatPid(app));

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByLabel('Account name')).toBeVisible();
    await expect.poll(() => dbPid(app), { timeout: 10_000 }).toBeNull();

    await app.close();
    await server.close();
  });

  test('reads come back after the DB process is killed', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]));
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);
    await expect(page.getByTestId('chat-message')).toHaveText([/chào bob/]);
    const before = await listed(page);

    await killAndAwaitReplacement(app, dbPid);
    const started = Date.now();
    await expect
      .poll(async () => (await conversations(page)).ok, { timeout: 5_000 })
      .toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect.poll(async () => (await messages(page, 1)).ok, { timeout: 5_000 }).toBe(true);
    expect(await listed(page)).toEqual(before);

    await app.close();
    await server.close();
  });

  test('a message sent before a DB kill is listed once after the DB restarts', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    const server = fakeServer('cs-1', history);
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);
    await sendAndSettle(page, 'before the db kill');

    await killAndAwaitReplacement(app, dbPid);
    await expect
      .poll(async () => {
        const r = await messages(page, 1);
        return r.ok ? r.data.messages.map((m) => m.body) : null;
      }, { timeout: 10_000 })
      .toEqual(['chào bob', 'before the db kill']);

    await sendAndSettle(page, 'after the db kill');
    await expect
      .poll(async () => {
        const r = await messages(page, 1);
        return r.ok ? r.data.messages.map((m) => m.body) : null;
      })
      .toEqual(['chào bob', 'before the db kill', 'after the db kill']);
    expect(history.get(1)!.filter((m) => m.body === 'before the db kill')).toHaveLength(1);

    await app.close();
    await server.close();
  });

  test('reads keep answering across a chat kill, and commands work once a replacement chat process is up', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]));
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);
    const dbBefore = await dbPid(app);

    const old = await chatPid(app);
    process.kill(old!, 'SIGKILL');
    expect((await messages(page, 1)).ok).toBe(true);
    expect((await conversations(page)).ok).toBe(true);
    expect(await dbPid(app)).toBe(dbBefore);

    await expect.poll(async () => {
      const now = await chatPid(app);
      return now !== null && now !== old;
    }, { timeout: 15_000 }).toBe(true);
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
    await sendAndSettle(page, 'after the chat restart');

    await app.close();
    await server.close();
  });

  test('chat.db holds no message body in plaintext', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob xin chào' }]]]));
    const port = await server.listen();
    const { app, page, userDataDir } = await launchApp({ chatPort: port });
    await signIn(page);
    await sendAndSettle(page, 'needle-4f9c1e-plaintext-probe');
    await expect(page.getByTestId('chat-message')).toHaveCount(2);
    const dir = await identityDir(userDataDir);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByLabel('Account name')).toBeVisible();
    await expect.poll(() => dbPid(app), { timeout: 10_000 }).toBeNull();

    const files = (await readdir(dir)).filter((name) => name.startsWith('chat.db'));
    expect(files).toContain('chat.db');
    const bytes = Buffer.concat(await Promise.all(files.map((name) => readFile(path.join(dir, name)))));
    expect(bytes.includes('SQLite format 3')).toBe(true);
    expect(bytes.includes('alice')).toBe(true);
    expect(bytes.includes('needle-4f9c1e-plaintext-probe')).toBe(false);
    expect(bytes.includes('chào bob xin chào')).toBe(false);

    await app.close();
    await server.close();
  });

  test('a lost key offers Reset chat data, and a reset signs in again without the old data', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    const first = fakeServer('cs-1', history);
    const port = await first.listen();
    const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'df-e2e-keylost-'));
    const one = await launchApp({ userDataDir, chatPort: port });
    await signIn(one.page);
    await first.close();
    await expect(one.page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
    const offline = one.page.getByLabel('Message', { exact: true });
    await offline.fill('unsent and about to be lost');
    await offline.press('Enter');
    await expect(one.page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'pending');
    const dir = await identityDir(userDataDir);
    await one.app.close();

    await writeFile(path.join(dir, 'key.bin'), Buffer.alloc(64, 7));
    const second = fakeServer('cs-2', history);
    await second.listen(port);
    const two = await launchApp({ userDataDir, chatPort: port });
    const panel = two.page.getByTestId('chat-status');
    await expect(panel).toHaveAttribute('data-state', 'key_lost');
    await expect(panel).toContainText('The key that protects your chat data could not be read.');
    expect(await dbPid(two.app)).toBeNull();

    await two.page.getByRole('button', { name: 'Reset chat data' }).click();
    await two.page.getByRole('button', { name: 'Confirm' }).click();
    await expect(two.page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
    await two.page.getByRole('button', { name: /Conversation 1/ }).click();
    await expect(two.page.getByTestId('chat-message')).toHaveText([/chào bob/]);
    expect(history.get(1)!.map((m) => m.body)).toEqual(['chào bob']);
    expect(second.received.filter((f) => f.type === FrameType.Send)).toEqual([]);

    await two.app.close();
    await second.close();
  });

  test('after switching identity the new user reads none of the old one\'s conversations', async () => {
    const a = fakeServer('cs-a', new Map([[1, [{ seq: 1, body: 'for bob only' }]]]));
    const b = fakeServer('cs-b', new Map([[2, [{ seq: 1, body: 'for carol only' }]]]));
    // The app's chat server is fixed at launch (CHAT_SERVER), so the second user's server takes over the same port.
    const port = await a.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);
    await expect(page.getByTestId('chat-message')).toHaveText([/for bob only/]);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByLabel('Account name')).toBeVisible();
    await a.close();
    await b.listen(port);
    await signIn(page, 'carol', 2);
    await expect(page.getByTestId('chat-message')).toHaveText([/for carol only/]);

    const list = await conversations(page);
    expect(list.ok && list.data.items.map((c) => c.convId)).toEqual([2]);
    const old = await messages(page, 1);
    expect(old.ok && old.data.messages).toEqual([]);

    await app.close();
    await b.close();
  });

  test('both window ports are brokered and neither ever reaches the page', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]));
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    const logs = collectLogs(app);
    await page.evaluate(() => {
      const w = window as unknown as { __portsSeen: number };
      w.__portsSeen = 0;
      window.addEventListener('message', (e) => (w.__portsSeen += e.ports.length));
    });
    await signIn(page);
    await expect.poll(() => logs.filter((l) => l.event === 'port.brokered').map((l) => l.link)).toEqual(expect.arrayContaining(['chatPort', 'dalPort', 'chatDal']));
    await killAndAwaitReplacement(app, dbPid);
    await expect.poll(() => logs.filter((l) => l.event === 'port.brokered' && l.link === 'dalPort').length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(await page.evaluate(() => (window as unknown as { __portsSeen: number }).__portsSeen)).toBe(0);

    await app.close();
    await server.close();
  });
});

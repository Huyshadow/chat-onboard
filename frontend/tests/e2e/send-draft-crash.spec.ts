import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { fakeServer } from '../helpers/fake-cs';
import { chatPid, dbPid, launchApp, signInDesktop } from './helpers';

// Gate 4: a message is safely accepted once its row commits. Until then the composer's text is the stored draft; the
// commit drops the draft in the same transaction. A crash on either side of the commit loses nothing and shows nothing
// twice: before it the text is back in the box, after it the message is in the thread once and the box is empty.
//
// "Before the commit" is made exact by pausing the chat process (SIGSTOP): the draft save goes to the DB process
// directly, the message goes through the chat process, so the draft commits and the message row cannot.

const composer = (page: Page) => page.getByLabel('Message', { exact: true });
const message = (page: Page, body: string) =>
  page.getByTestId('chat-message').filter({ has: page.getByText(body, { exact: true }) });

/** SIGKILL of the whole app: the chat and DB processes first (they would outlive the main process), then the main one. */
async function crash(app: ElectronApplication) {
  const pids = [await chatPid(app), await dbPid(app), app.process().pid].filter((p): p is number => typeof p === 'number');
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  await app.close().catch(() => undefined);
}

async function stack() {
  const fake = fakeServer('cs-send-draft', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), { http: true, fanout: true });
  const port = await fake.listen();
  const apps: ElectronApplication[] = [];
  return {
    fake,
    async open(userDataDir?: string) {
      const { app, page, userDataDir: dir } = await launchApp({ chatPort: port, ...(userDataDir && { userDataDir }) });
      apps.push(app);
      if (!userDataDir) await signInDesktop(page, 'bob');
      await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 20_000 });
      await page.getByRole('button', { name: /^Conversation 1\b/ }).click();
      return { app, page, userDataDir: dir };
    },
    async dispose() {
      for (const app of apps) await app.close().catch(() => undefined);
      await fake.close();
    },
  };
}

test.describe('send draft across a crash (desktop)', () => {
  test('killed before the row commits → the text is back in the box, nothing was sent', async () => {
    test.setTimeout(90_000);
    const s = await stack();
    try {
      const first = await s.open();
      const chat = await chatPid(first.app);
      expect(chat).not.toBeNull();
      process.kill(chat!, 'SIGSTOP');
      await composer(first.page).fill('typed then crashed');
      await composer(first.page).press('Enter');
      // The box empties only after the draft committed; the bubble is drawn, its row cannot commit (chat paused).
      await expect(composer(first.page)).toHaveValue('');
      await expect(message(first.page, 'typed then crashed')).toHaveCount(1);
      await crash(first.app);

      const second = await s.open(first.userDataDir);
      await expect(composer(second.page)).toHaveValue('typed then crashed', { timeout: 10_000 });
      await expect(message(second.page, 'typed then crashed')).toHaveCount(0);
      expect(s.fake.sentItems.filter((i) => i.body === 'typed then crashed')).toEqual([]);
    } finally {
      await s.dispose();
    }
  });

  test('killed after the row commits → the message is there once, the box is empty', async () => {
    test.setTimeout(90_000);
    const s = await stack();
    try {
      const first = await s.open();
      await composer(first.page).fill('committed then crashed');
      await composer(first.page).press('Enter');
      await expect(composer(first.page)).toHaveValue('');
      // `sent` is the markSent write: the row is committed by then.
      await expect(message(first.page, 'committed then crashed')).toHaveAttribute('data-state', 'sent', { timeout: 20_000 });
      await crash(first.app);

      const second = await s.open(first.userDataDir);
      await expect(message(second.page, 'committed then crashed')).toHaveCount(1, { timeout: 10_000 });
      await expect(composer(second.page)).toHaveValue('');
      expect(s.fake.stored(1).filter((m) => m.body === 'committed then crashed')).toHaveLength(1);
    } finally {
      await s.dispose();
    }
  });
});

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { fakeServer } from '../helpers/fake-cs';
import { chatPid, collectLogs, launchApp, signInDesktop, type DesktopWindow } from './helpers';

// One scenario per pattern DeskFlow took from the Chat PC 26.10.11 teardown (~/Desktop/chat-pc-teardown.html),
// run against the packaged app. Each test names the finding it checks.

const HOUR = 3_600_000;

async function signIn(page: Page) {
  await signInDesktop(page);
  await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online');
  await page.getByRole('button', { name: /Conversation 1/ }).click();
}

/** Types and sends through the composer: the Page mints the client_msg_id (v1/2). */
async function sendTyped(page: Page, body: string) {
  const input = page.getByLabel('Message', { exact: true });
  await input.fill(body);
  await input.press('Enter');
  await expect(input).toHaveValue('');
}

/** The IPC hand-over the composer makes, called again as a retry would: the same id and ts. */
function handOver(page: Page, body: string, clientMsgId: string) {
  return page.evaluate(
    async ({ body, clientMsgId }) => {
      const r = await (window as unknown as DesktopWindow).desktop.chat.send({ convId: 1, body, clientMsgId, ts: Number(clientMsgId) });
      if (!r.ok) throw new Error(r.error.code);
      return r.data.clientMsgId;
    },
    { body, clientMsgId },
  );
}

async function killChat(app: ElectronApplication) {
  const pid = await chatPid(app);
  expect(pid).not.toBeNull();
  process.kill(pid!, 'SIGKILL');
}

test.describe('Chat PC patterns in DeskFlow', () => {
  test('#send cliMsgId: the Page mints ids from the server clock, never backwards, and a resend of the same id is one message', async () => {
    // The server runs an hour ahead of this machine: an id that follows the server clock is easy to tell apart.
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), { http: true, clock: () => Date.now() + HOUR });
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);

    // ENGINE_READY carried HELLO_OK's clock (F3): the first id is already server time.
    const idOf = async (body: string) => {
      await expect.poll(() => server.sentItems.find((i) => i.body === body)?.client_msg_id).toBeTruthy();
      return server.sentItems.find((i) => i.body === body)!.client_msg_id;
    };
    await sendTyped(page, 'first');
    const first = Number(await idOf('first'));
    expect(Math.abs(first - (Date.now() + HOUR))).toBeLessThan(10_000);
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');

    await sendTyped(page, 'second');
    const second = await idOf('second');
    expect(Number(second)).toBeGreaterThan(first);
    expect(Math.abs(Number(second) - (Date.now() + HOUR))).toBeLessThan(10_000);

    // The page retries a hand-over it thinks timed out: same id, and the server sees it once.
    expect(await handOver(page, 'second', second)).toBe(second);
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');
    const sends = server.sentItems.filter((f) => f.client_msg_id === second);
    expect(sends).toHaveLength(1);

    await app.close();
    await server.close();
  });

  test('#send stages: a send is logged stage by stage under its id, and its text never reaches the log', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), { http: true });
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    const logs = collectLogs(app);
    await signIn(page);

    await sendTyped(page, 'secret words 42');
    await expect.poll(() => server.sentItems.find((i) => i.body === 'secret words 42')?.client_msg_id).toBeTruthy();
    const id = server.sentItems.find((i) => i.body === 'secret words 42')!.client_msg_id;
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');
    // Text is sent beside its outbox save (proposal cases 1-3), so "saved" may come before or after "transmit";
    // "acked" always follows "transmit".
    const stages = () => logs.filter((l) => l.event === 'chat.send_stage' && l.clientMsgId === id).map((l) => l.stage as string);
    await expect.poll(() => [...stages()].sort()).toEqual(['acked', 'saved', 'transmit']);
    expect(stages().indexOf('transmit')).toBeLessThan(stages().indexOf('acked'));
    expect(JSON.stringify(logs)).not.toContain('secret words 42');

    await app.close();
    await server.close();
  });

  test('#send SAVE_TEMP_MSG: a message written offline survives a chat-process crash and reaches the server once', async () => {
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    const first = fakeServer('cs-1', history, { http: true });
    const port = await first.listen();
    const { app, page } = await launchApp({ chatPort: port });
    await signIn(page);

    await first.close();
    await expect(page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('written offline');
    await message.press('Enter');
    await expect(page.getByTestId('chat-message').last()).toContainText('written offline');
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'pending');

    // The outbox was saved before anything could be sent; the restarted process reads it back from disk.
    await killChat(app);
    const second = fakeServer('cs-2', history, { http: true });
    await second.listen(port);
    await expect(page.getByTestId('chat-status')).toContainText('cs-2', { timeout: 20_000 });
    await expect(page.getByTestId('chat-message').last()).toContainText('written offline', { timeout: 20_000 });
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent', { timeout: 20_000 });
    expect(history.get(1)!.filter((m) => m.body === 'written offline')).toHaveLength(1);

    await app.close();
    await second.close();
  });

  test('an offline message survives a full app restart and is sent once under its id', async () => {
    test.setTimeout(60_000);
    const history = new Map([[1, [{ seq: 1, body: 'chào bob' }]]]);
    let server: ReturnType<typeof fakeServer> | undefined = fakeServer('cs-1', history, { http: true });
    let running: ElectronApplication | undefined;
    try {
      const port = await server.listen();
      const first = await launchApp({ chatPort: port });
      running = first.app;
      await signIn(first.page);
      await server.close();
      server = undefined;
      await expect(first.page.getByTestId('chat-status')).not.toHaveAttribute('data-state', 'online');
      const id = String(Date.now());
      expect(await handOver(first.page, 'saved across app restart', id)).toBe(id);
      await expect(first.page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'pending');
      await first.app.close();
      running = undefined;

      const second = await launchApp({ userDataDir: first.userDataDir, chatPort: port });
      running = second.app;
      await second.page.getByRole('button', { name: /Conversation 1/ }).click();
      const restored = second.page.getByTestId('chat-message').last();
      await expect(restored).toContainText('saved across app restart');
      await expect(restored).toHaveAttribute('data-state', 'pending');

      server = fakeServer('cs-2', history, { http: true });
      await server.listen(port);
      await expect(second.page.getByTestId('chat-status')).toContainText('cs-2', { timeout: 20_000 });
      await expect(restored).toHaveAttribute('data-state', 'sent', { timeout: 20_000 });
      expect(history.get(1)!.filter((m) => m.body === 'saved across app restart')).toEqual([
        expect.objectContaining({ seq: 2, id }),
      ]);
      expect(server.sentItems.filter((f) => f.client_msg_id === id)).toHaveLength(1);
      await expect(second.page.getByTestId('chat-message')).toHaveCount(2);
    } finally {
      await running?.close();
      await server?.close();
    }
  });

  test('#ipc port broker: chat and DB reads run over brokered ports, and neither port ever enters the page, even when it is replaced', async () => {
    const server = fakeServer('cs-1', new Map([[1, [{ seq: 1, body: 'chào bob' }]]]), { http: true });
    const port = await server.listen();
    const { app, page } = await launchApp({ chatPort: port });
    const logs = collectLogs(app);
    // Chat re-posts its port into the page with window.postMessage; DeskFlow's stays in the preload.
    await page.evaluate(() => {
      const w = window as unknown as { __portsSeen: number };
      w.__portsSeen = 0;
      window.addEventListener('message', (e) => (w.__portsSeen += e.ports.length));
    });
    await signIn(page);
    await expect(page.getByTestId('chat-message')).toHaveText([/chào bob/]);
    await expect.poll(() => logs.some((l) => l.event === 'ipc.call' && l.proc === 'db' && l.via === 'port' && l.channel === 'chat:messages')).toBe(true);

    await killChat(app);
    await expect.poll(() => logs.filter((l) => l.event === 'port.brokered').length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('chat-status')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
    const message = page.getByLabel('Message', { exact: true });
    await message.fill('after the swap');
    await message.press('Enter');
    await expect(page.getByTestId('chat-message').last()).toHaveAttribute('data-state', 'sent');

    const page$ = await page.evaluate(() => ({
      portsSeen: (window as unknown as { __portsSeen: number }).__portsSeen,
      chatKeys: Object.keys((window as unknown as DesktopWindow).desktop.chat).sort(),
      values: Object.values((window as unknown as DesktopWindow).desktop.chat).map((v) => typeof v),
    }));
    expect(page$.portsSeen).toBe(0);
    const links = new Set(logs.filter((l) => l.event === 'port.brokered').map((l) => l.link));
    expect([...links].sort()).toEqual(['chatDal', 'chatPort', 'dalPort']);
    expect(page$.values.every((t) => t === 'function')).toBe(true);
    expect(page$.chatKeys).toEqual(
      ['attach', 'conversationTitles', 'conversations', 'createConversation', 'discard', 'history', 'keepTitles', 'keptTitles', 'loadDraft', 'login', 'logout', 'markReactionPlayed', 'markRead', 'messages', 'onChanged', 'onReactEvent', 'onStatus', 'onUploadProgress', 'presence', 'reactBatch', 'reactPartText', 'receipts', 'resetData', 'retry', 'saveAttachment', 'saveDraft', 'search', 'searchUsers', 'send', 'status', 'tryAgain'].sort(),
    );

    await app.close();
    await server.close();
  });
});

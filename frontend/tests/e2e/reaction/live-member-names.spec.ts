import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { LIVE_SKIP, WireDevice, accountName, createGroup, liveEnv, messageRows, openLiveDevice, runId, startLiveWeb, type LiveWeb } from './live';

// The reactions dialog names people by the chat's members (GET /conversations `members`), not by their account. A group of four:
// Tom writes, Linh, Zed and I react, and my dialog on Tom's message shows "You", "Linh Pham", "Zed Vo" and nobody as an account.
// Run: bash scripts/test-live.sh ui tests/e2e/reaction/live-member-names.spec.ts   (OKR_CLIENT=desktop for the desktop app;
// HEADED=1 shows the window; HOLD=1 also keeps it open with the dialog up until you close it, to click around yourself).
// The screenshot goes to MEMBER_NAMES_SHOT, or test-results/member-names.png.

const live = liveEnv();
const HEADED = process.env.HEADED === '1' || process.env.HOLD === '1';

function addNamed(people: { login: string; display: string }[]): void {
  for (const p of people) {
    execFileSync(path.resolve('.run/live/chat'), ['user', 'add', p.login, '--display', p.display, '--password-stdin'],
      { input: `${live!.password}\n`, env: process.env, stdio: ['pipe', 'ignore', 'inherit'] });
  }
}

test.describe('live: reaction names', () => {
  test.skip(live === null, LIVE_SKIP);

  test('the dialog on someone else\'s message shows each member\'s display name', async () => {
    test.setTimeout(process.env.HOLD === '1' ? 0 : 120_000);
    const run = runId();
    const [me, tom, linh, zed] = ['me', 'tom', 'linh', 'zed'].map((role) => accountName(run, role)) as [string, string, string, string];
    addNamed([
      { login: me, display: 'Huy Dang' }, { login: tom, display: 'Tom Tran' },
      { login: linh, display: 'Linh Pham' }, { login: zed, display: 'Zed Vo' },
    ]);
    const title = `Lunch crew ${run}`;
    const conv = await createGroup(live!, me, [tom, linh, zed], title);
    const [wTom, wLinh, wZed, wMe] = await Promise.all([tom, linh, zed, me].map((u) => WireDevice.connect(live!, u, `${u}-wire`)));
    if (!wTom || !wLinh || !wZed || !wMe) throw new Error('Could not connect every live reaction member');
    let web: LiveWeb | null = null;
    try {
      const body = `Lunch at 12? ${run}`;
      const ack = await wTom.send(conv, body);
      expect(ack?.server_id, 'Tom\'s message should be saved').toBeTruthy();
      const msg = ack!.server_id!;
      await wLinh.react(conv, msg, 'heart');
      await wLinh.react(conv, msg, 'heart');
      await wZed.react(conv, msg, 'haha');
      await wMe.react(conv, msg, 'like');
      await wTom.react(conv, msg, 'wow');

      web = await startLiveWeb(live!, null, HEADED);
      const dev = await openLiveDevice(web, live!, me, title);
      const row = messageRows(dev.page).filter({ hasText: body });
      await expect(row).toHaveCount(1, { timeout: 30_000 });
      const chip = row.getByRole('button', { name: /^Reactions:/ });
      await expect(chip).toBeVisible({ timeout: 15_000 });
      await chip.click();
      const dialog = dev.page.getByRole('dialog', { name: 'Reactions' });
      const names = dialog.locator('[data-testid="reaction-row"] .chat-reactions-name');
      await expect(names).toHaveText(['You', 'Linh Pham', 'Tom Tran', 'Zed Vo'], { timeout: 15_000 });
      await dialog.screenshot({ path: process.env.MEMBER_NAMES_SHOT ?? 'test-results/member-names.png' });
      if (process.env.HOLD === '1') await dev.page.waitForEvent('close', { timeout: 0 });
    } finally {
      for (const w of [wTom, wLinh, wZed, wMe]) w.close();
      await web?.close();
    }
  });
});

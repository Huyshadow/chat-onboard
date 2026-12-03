import { expect, test } from '@playwright/test';
import { recordCheck } from '../../helpers/reaction/report';
import { KEY_OF, LIVE_SKIP, accountName, liveEnv, messageRows, nonZero, runId } from './live';
import { O2oWire, chipCounts, o2oWorld, openO2oDevice, reopen, tapReact, until, wait, waitForCounts, type O2oDevice, type World } from './live-o2o';

// OKR criterion 4 (O2O), the person's own taps while the device is offline:
//   offline-taps-committed-once   C taps while offline, the link comes back and the first REACT's answer is LOST on the way back (the server
//                                 applied it, the client never heard): the client sends the same ids again, and the server holds each tap
//                                 exactly once.
//   offline-taps-survive-reload   C taps while offline, reloads the page still offline, then the link comes back: the taps are delivered once.
// A tap is a real click on the picker bar. "Offline" is the gate in front of the chat socket cut and the core's HTTP calls failing.
// Run: bash scripts/okr-b.sh o2o   (OKR_O2O_FAKE=1 runs it on the protocol-v11 fake server to develop the spec: nothing is recorded then)

const LIVE = liveEnv() !== null;
const SETTLE_MS = 60_000;
const QUIET_MS = 8_000;

interface Tap { msg: number; label: string }

/** What the taps add up to on the server: counts per message (the viewer is the only one reacting). */
function ledgerOf(taps: Tap[]): Map<number, Record<string, number>> {
  const out = new Map<number, Record<string, number>>();
  for (const t of taps) {
    const counts = out.get(t.msg) ?? {};
    const key = KEY_OF[t.label]!;
    counts[key] = (counts[key] ?? 0) + 1;
    out.set(t.msg, counts);
  }
  return out;
}

async function setup(world: World) {
  const run = runId();
  const [c, a, third] = ['viewer', 'author', 'other'].map((role) => accountName(run, role)) as [string, string, string];
  const title = `okr-taps-${run}`;
  world.addUsers([c, a, third]);
  const { conv, rail } = await world.group(c, [a, third], title);
  const wireA = await O2oWire.connect(world, a, 'wire-a');
  const bodies = [1, 2, 3, 4].map((n) => `okr taps x${n} ${run}`);
  const ids: number[] = [];
  for (const body of bodies) {
    const ack = await wireA.send(conv, body);
    expect(ack?.server_id, `the message "${body}" was not saved`).toBeGreaterThan(0);
    ids.push(ack!.server_id!);
  }
  return { c, conv, rail, wireA, bodies, ids };
}

/** The server's per-message counts, and C's own emojis, for the four messages. */
async function serverState(world: World, c: string, conv: number, ids: number[]) {
  const truth = await world.truth(c, conv, ids);
  return ids.map((id) => ({ counts: nonZero(truth.get(id)!.counts), mine: truth.get(id)!.mine }));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

test.describe('live OKR 4: offline taps', () => {
  test.skip(!LIVE && process.env.OKR_O2O_FAKE !== '1', LIVE_SKIP);
  const record = (check: Parameters<typeof recordCheck>[0]) => {
    console.log(`[okr o2o] ${check.name} ${check.status}: ${check.measured}`);
    if (LIVE) recordCheck(check);
  };

  test('taps made offline are committed once, even when the first answer is lost', async () => {
    test.setTimeout(240_000);
    const world = (await o2oWorld())!;
    const { c, conv, rail, wireA, bodies, ids } = await setup(world);
    const dev: O2oDevice & { web: { close(): Promise<void> } } = await openO2oDevice(world, c, rail, process.env.HEADED === '1');
    try {
      const { page } = dev;
      for (const body of bodies) await expect(messageRows(page).filter({ hasText: body })).toHaveCount(1, { timeout: 30_000 });
      await dev.goOffline();
      const taps: Tap[] = [
        { msg: 0, label: 'Like' }, { msg: 0, label: 'Like' }, { msg: 1, label: 'Heart' }, { msg: 2, label: 'Haha' }, { msg: 2, label: 'Wow' }, { msg: 3, label: 'Sad' },
      ];
      for (const t of taps) { await tapReact(page, bodies[t.msg]!, t.label); await wait(120); }
      const ledger = ledgerOf(taps);
      const expectedLocal = bodies.map((body, i) => ({ body, counts: ledger.get(i) ?? {} }));
      const shownOffline = await waitForCounts(page, expectedLocal, 10_000);
      expect(await serverState(world, c, conv, ids), 'nothing may reach the server while C is offline').toEqual(ids.map(() => ({ counts: {}, mine: [] })));

      // The link comes back; the answer to the first REACT is lost on the way.
      dev.gate.loseNextAcks(1);
      const back = await dev.goOnline();
      const wanted = ids.map((_, i) => ({ counts: ledger.get(i) ?? {}, mine: [...new Set(taps.filter((t) => t.msg === i).map((t) => KEY_OF[t.label]!))].sort() }));
      const settled = await until(() => serverState(world, c, conv, ids), (s) => same(s, wanted), SETTLE_MS);
      const firstReactAt = dev.gate.reacts()[0]?.at ?? null;
      // Give a wrongly doubled op time to show, then read the truth again.
      await wait(QUIET_MS);
      const final = await serverState(world, c, conv, ids);
      const sent = dev.gate.reacts().flatMap((f) => f.ids);
      const unique = new Set(sent);
      const resent = sent.length - unique.size;
      const uiFinal = await Promise.all(bodies.map((body) => chipCounts(page, body)));
      const uiOk = same(uiFinal.map((u) => (u ? nonZero(u) : {})), wanted.map((w) => w.counts));
      const exact = same(final, wanted);
      const ackLost = dev.gate.lostAcks;
      record({
        row: 'o2o', name: 'offline-taps-committed-once', tier: 'playwright',
        measured: `${world.kind === 'live' ? 'live' : 'fake'} stack, ${process.env.HEADED === '1' ? 'headed' : 'headless'} Chromium: ${taps.length} taps while offline (chips showed them pending: ${shownOffline !== null}); nothing reached the server offline; `
          + `link back, ${ackLost} REACT answer(s) lost on the way back; the client sent ${sent.length} op id(s) in ${dev.gate.reacts().length} REACT frame(s), ${unique.size} distinct (${resent} sent again); `
          + `server after ${firstReactAt === null ? 'never' : `${settled.held ? 'settling' : 'not settling'} (first REACT ${firstReactAt - back} ms after the link came back)`}: ${JSON.stringify(final.map((f) => f.counts))} vs the taps ${JSON.stringify(wanted.map((w) => w.counts))}; `
          + `chips of C equal the server: ${uiOk}`,
        threshold: 'the server holds each offline tap exactly once (counts equal the taps, none lost, none doubled), also when the first REACT answer was lost',
        status: ackLost === 0 ? 'deferred' : exact && uiOk && unique.size === taps.length ? 'pass' : 'fail',
      });
      if (ackLost === 0) console.log('[okr o2o] the first REACT answer was not lost (the gate saw none): deferred');
      expect(ackLost, 'the gate must lose one REACT_ACK_BATCH for the check to mean anything').toBeGreaterThan(0);
      expect(settled.held, `the server never reached the taps (got ${JSON.stringify(settled.value.map((s) => s.counts))})`).toBe(true);
      expect(final, 'server state after the quiet period').toEqual(wanted);
      expect(uiOk, `chips of C ${JSON.stringify(uiFinal)}`).toBe(true);
      expect(unique.size, 'distinct op ids sent').toBe(taps.length);
    } finally {
      wireA.close();
      await dev.close();
      await world.close?.();
    }
  });

  test('taps made offline survive a reload while still offline and are delivered once', async () => {
    test.setTimeout(240_000);
    const world = (await o2oWorld())!;
    const { c, conv, rail, wireA, bodies, ids } = await setup(world);
    const dev: O2oDevice & { web: { close(): Promise<void> } } = await openO2oDevice(world, c, rail, process.env.HEADED === '1');
    try {
      const { page } = dev;
      for (const body of bodies) await expect(messageRows(page).filter({ hasText: body })).toHaveCount(1, { timeout: 30_000 });
      await dev.goOffline();
      const taps: Tap[] = [
        { msg: 0, label: 'Heart' }, { msg: 1, label: 'Wow' }, { msg: 2, label: 'Like' }, { msg: 3, label: 'Angry' }, { msg: 0, label: 'Heart' },
      ];
      for (const t of taps) { await tapReact(page, bodies[t.msg]!, t.label); await wait(120); }
      const ledger = ledgerOf(taps);
      const expectedLocal = bodies.map((body, i) => ({ body, counts: ledger.get(i) ?? {} }));
      expect(await waitForCounts(page, expectedLocal, 10_000), 'the taps should show pending before the reload').not.toBeNull();
      await wait(1_500);
      // Reload with the network still off: what the person made must come back from the device's own storage.
      await page.reload();
      await expect(page.getByTestId('web-status')).not.toHaveAttribute('data-state', 'online', { timeout: 30_000 });
      await reopen(page, rail);
      for (const body of bodies) await expect(messageRows(page).filter({ hasText: body })).toHaveCount(1, { timeout: 30_000 });
      const afterReload = await waitForCounts(page, expectedLocal, 15_000);
      const shownAfterReload = await Promise.all(bodies.map((body) => chipCounts(page, body)));
      const sentOffline = dev.gate.reacts().length;
      expect(await serverState(world, c, conv, ids), 'nothing may reach the server while C is offline').toEqual(ids.map(() => ({ counts: {}, mine: [] })));

      const back = await dev.goOnline();
      const wanted = ids.map((_, i) => ({ counts: ledger.get(i) ?? {}, mine: [...new Set(taps.filter((t) => t.msg === i).map((t) => KEY_OF[t.label]!))].sort() }));
      const settled = await until(() => serverState(world, c, conv, ids), (s) => same(s, wanted), SETTLE_MS);
      const settledAt = Date.now() - back;
      await wait(QUIET_MS);
      const final = await serverState(world, c, conv, ids);
      const sent = dev.gate.reacts().flatMap((f) => f.ids);
      const unique = new Set(sent);
      const uiFinal = await Promise.all(bodies.map((body) => chipCounts(page, body)));
      const uiOk = same(uiFinal.map((u) => (u ? nonZero(u) : {})), wanted.map((w) => w.counts));
      const exact = same(final, wanted);
      record({
        row: 'o2o', name: 'offline-taps-survive-reload', tier: 'playwright',
        measured: `${world.kind === 'live' ? 'live' : 'fake'} stack, ${process.env.HEADED === '1' ? 'headed' : 'headless'} Chromium: ${taps.length} taps while offline, page reloaded still offline `
          + `(chips after the reload ${afterReload !== null ? 'showed the pending taps' : `did NOT show them: ${JSON.stringify(shownAfterReload)}`}; ${sentOffline} REACT frames left the device while offline); `
          + `link back: server holds ${JSON.stringify(final.map((f) => f.counts))} vs the taps ${JSON.stringify(wanted.map((w) => w.counts))} ${settled.held ? `(reached ${settledAt} ms after the link came back)` : '(never reached)'}; `
          + `${sent.length} op id(s) sent, ${unique.size} distinct; chips of C equal the server: ${uiOk} (${JSON.stringify(uiFinal)})`,
        threshold: 'after a reload while offline the taps are still on screen (pending), nothing is sent while offline, and once the link is back the server holds each exactly once (none lost, none doubled) and the chips equal the server',
        status: afterReload !== null && exact && uiOk && sentOffline === 0 ? 'pass' : 'fail',
      });
      expect(afterReload, `chips after the reload: ${JSON.stringify(shownAfterReload)}`).not.toBeNull();
      expect(sentOffline, 'REACT frames sent while offline').toBe(0);
      expect(settled.held, `the server never reached the taps (got ${JSON.stringify(settled.value.map((s) => s.counts))})`).toBe(true);
      expect(final, 'server state after the quiet period').toEqual(wanted);
      expect(uiOk, `chips of C ${JSON.stringify(uiFinal)}`).toBe(true);
    } finally {
      wireA.close();
      await dev.close();
      await world.close?.();
    }
  });
});

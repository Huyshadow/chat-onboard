import { expect, test } from '@playwright/test';
import { LIVE_SKIP, accountName, liveEnv, messageWith, nonZero, openBar, runId } from './live';
import { O2oWire, chipCounts, o2oWorld, openO2oDevice, tapReact, type O2oDevice } from './live-o2o';

test('a later ADD from the same account is visible while the CLEAR ACK is missing', async () => {
  test.skip(!liveEnv(), LIVE_SKIP);
  test.setTimeout(90_000);
  const world = (await o2oWorld())!;
  const run = runId();
  const user = accountName(run, 'viewer');
  const author = accountName(run, 'author');
  const third = accountName(run, 'other');
  world.addUsers([user, author, third]);
  const { conv, rail } = await world.group(user, [author, third], `clear-race-${run}`);
  const wire = await O2oWire.connect(world, author, 'author-wire');
  const body = `Same account CLEAR race ${run}`;
  const ack = await wire.send(conv, body).finally(() => wire.close());
  expect(ack?.server_id).toBeGreaterThan(0);
  const msg = ack!.server_id!;
  const serverCounts = async () => nonZero((await world.truth(user, conv, [msg])).get(msg)!.counts);
  const options = { timeout: 15_000 };
  const clearing = await openO2oDevice(world, user, rail);
  let adding: O2oDevice | undefined;
  try {
    const other = adding = await openO2oDevice(world, user, rail);
    const row = messageWith(clearing.page, body);
    await expect(row).toBeVisible(options);
    await expect(messageWith(other.page, body)).toBeVisible(options);

    await tapReact(other.page, body, 'Heart');
    await expect.poll(serverCounts, options).toEqual({ heart: 1 });
    await expect.poll(() => chipCounts(clearing.page, body), options).toEqual({ heart: 1 });

    // All CLEAR replies, including retries, stay off this device until after the assertion.
    clearing.gate.loseNextAcks(Number.MAX_SAFE_INTEGER);
    await openBar(clearing.page, row);
    await row.getByRole('menuitem', { name: 'Remove my reactions' }).click();
    await clearing.page.keyboard.press('Escape');
    await expect.poll(() => clearing.gate.lostAcks, options).toBeGreaterThan(0);
    await expect.poll(serverCounts, options).toEqual({});
    await expect.poll(() => chipCounts(other.page, body), options).toEqual({});

    await tapReact(other.page, body, 'Heart');
    await expect.poll(serverCounts, options).toEqual({ heart: 1 });
    await expect.poll(() => chipCounts(other.page, body), options).toEqual({ heart: 1 });
    await expect.poll(() => chipCounts(clearing.page, body), {
      ...options, message: 'the later ADD must be visible even with the CLEAR ACK withheld',
    }).toEqual({ heart: 1 });
  } finally {
    await Promise.all([clearing.close(), adding?.close()]);
  }
});

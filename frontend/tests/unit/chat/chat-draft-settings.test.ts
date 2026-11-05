import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSettingsService } from '../../../src/main/adapters/settings/settings-service';
import { SettingsPatch } from '../../../src/shared/ipc/channels/settings';
import { createLogger } from '../../../src/platform/logger';

const dirs: string[] = [];
const log = createLogger([]);
async function fixture(version = 4) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'chat-settings-'));
  dirs.push(dir);
  const chat = { user: 'alice', server: 'localhost:7001', device: 'device-a' };
  await fs.writeFile(join(dir, 'settings.json'), JSON.stringify({ version, appearance: { theme: 'dark' }, chat }));
  let fail = false;
  const service = await createSettingsService({ dir, log, applyTheme: () => {}, fs: { ...fs, rename: async (from, to) => {
    if (fail) throw new Error('disk unavailable');
    await fs.rename(from, to);
  } } });
  return { dir, chat, service, fail: (next: boolean) => { fail = next; } };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

describe('chat settings persistence', () => {
  it('upgrades v4 and serializes chat and appearance updates', async () => {
    const { service, dir } = await fixture();
    await Promise.all([service.update({ appearance: { theme: 'light' } }), service.setChat(null)]);
    expect(JSON.parse(await fs.readFile(join(dir, 'settings.json'), 'utf8'))).toEqual({ version: 6, appearance: { theme: 'light' }, chat: null });
    expect(SettingsPatch.safeParse({ legacyDraftSuppressed: [] }).success).toBe(false);
  });
  it('keeps ordinary settings updates effective in memory after failed persistence', async () => {
    const f = await fixture(); f.fail(true);
    await expect(f.service.update({ appearance: { theme: 'light' } })).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
    expect(f.service.view().settings.appearance.theme).toBe('light');
  });
});

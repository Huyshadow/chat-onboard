import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSettingsService } from '../../../src/main/settings/settings-service';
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

describe('main-owned legacy draft suppression', () => {
  it('migrates v4 and persists exact deduplicated identity keys while preserving settings', async () => {
    const { service, dir, chat } = await fixture();
    expect(service.view().settings).toMatchObject({ legacyDraftSuppressed: [] });
    await service.suppressLegacyDraftImport('alice@localhost:7001');
    await service.suppressLegacyDraftImport('alice@localhost:7001');
    await service.suppressLegacyDraftImport('alice@127.0.0.1:7001');
    const disk = JSON.parse(await fs.readFile(join(dir, 'settings.json'), 'utf8'));
    expect(disk).toMatchObject({ version: 5, appearance: { theme: 'dark' }, chat,
      legacyDraftSuppressed: ['alice@localhost:7001', 'alice@127.0.0.1:7001'] });
    expect(SettingsPatch.safeParse({ legacyDraftSuppressed: [] }).success).toBe(false);
  });

  it('leaves memory unchanged after failed suppression and actually persists a retry', async () => {
    const f = await fixture();
    const before = f.service.view();
    f.fail(true);
    await expect(f.service.suppressLegacyDraftImport('alice@localhost:7001')).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
    expect(f.service.view()).toEqual(before);
    f.fail(false);
    await f.service.suppressLegacyDraftImport('alice@localhost:7001');
    const reopened = await createSettingsService({ dir: f.dir, log, applyTheme: () => {} });
    expect(reopened.view().settings.legacyDraftSuppressed).toEqual(['alice@localhost:7001']);
  });

  it('serializes suppression with ordinary settings updates without losing either', async () => {
    const { service, dir } = await fixture();
    await Promise.all([
      service.suppressLegacyDraftImport('alice@localhost:7001'),
      service.update({ appearance: { theme: 'light' } }),
      service.setChat(null),
    ]);
    expect(JSON.parse(await fs.readFile(join(dir, 'settings.json'), 'utf8'))).toMatchObject({
      chat: null, appearance: { theme: 'light' }, legacyDraftSuppressed: ['alice@localhost:7001'],
    });
  });

  it('refuses suppression when the settings file is read-only', async () => {
    const { service } = await fixture(99);
    expect(service.view().readOnly).toBe(true);
    await expect(service.suppressLegacyDraftImport('alice@localhost:7001')).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
  });

  it('keeps ordinary settings updates effective in memory after failed persistence', async () => {
    const f = await fixture();
    f.fail(true);
    await expect(f.service.update({ appearance: { theme: 'light' } })).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
    expect(f.service.view().settings.appearance.theme).toBe('light');
  });
});

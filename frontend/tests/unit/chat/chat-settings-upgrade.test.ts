import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSettingsService } from '../../../src/main/adapters/settings/settings-service';
import { createLogger } from '../../../src/platform/logger';

const dirs: string[] = [];
const log = createLogger([]);
const chat = { user: 'alice', device: 'deskflow-a1b2c3d4' };
const supported = { appearance: { theme: 'dark' }, chat };
async function fixture(version = 5, stored: object = { ...chat, server: 'localhost:7001', migrateFullyDone: true }) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'chat-upgrade-')); dirs.push(dir);
  const file = join(dir, 'settings.json');
  await fs.writeFile(file, JSON.stringify({ version, ...supported, chat: stored, legacyDraftSuppressed: ['alice@localhost:7001'] }));
  let fail = false;
  const service = await createSettingsService({ dir, log, applyTheme: () => {}, fs: { ...fs, rename: async (from, to) => {
    if (fail) throw new Error('disk unavailable');
    await fs.rename(from, to);
  } } });
  return { file, service, fail: () => { fail = true; } };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }))); });
describe('current chat settings upgrade', () => {
  it('projects a v5 profile with import flags into supported fields and saves v7', async () => {
    const f = await fixture();
    expect(f.service.view()).toMatchObject({ readOnly: false, settings: supported });
    expect(f.service.view().settings).toEqual(supported);
    await f.service.update({ appearance: { theme: 'light' } });
    expect(JSON.parse(await fs.readFile(f.file, 'utf8'))).toEqual({ version: 7, appearance: { theme: 'light' }, chat });
  });
  it('drops the server from a v6 profile: the chat servers are the app\'s, not the user\'s', async () => {
    const f = await fixture(6, { ...chat, server: 'localhost:7001' });
    expect(f.service.view().settings).toEqual(supported);
  });
  it('keeps future files read-only and leaves their original bytes untouched', async () => {
    const f = await fixture(99); const before = await fs.readFile(f.file, 'utf8');
    expect(f.service.view().readOnly).toBe(true);
    await f.service.update({ appearance: { theme: 'light' } });
    expect(await fs.readFile(f.file, 'utf8')).toBe(before);
  });
  it('retains the prior durable profile if a settings save fails', async () => {
    const f = await fixture(); const before = await fs.readFile(f.file, 'utf8');
    f.fail();
    await expect(f.service.update({ appearance: { theme: 'light' } })).rejects.toMatchObject({ code: 'E_NOT_SAVED' });
    expect(await fs.readFile(f.file, 'utf8')).toBe(before);
  });
});

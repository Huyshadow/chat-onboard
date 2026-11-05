import { describe, expect, it } from 'vitest';
import { createSettingsApplication } from '../../../src/main/application/settings';
import type { SettingsDeps } from '../../../src/main/application/settings-ports';
import { SettingsNotSavedError, type SettingsValue, type SettingsViewValue } from '../../../src/shared/domain/settings-domain';

const initial: SettingsValue = { appearance: { theme: 'system' }, chat: null };
const alice = { user: 'alice', server: 'localhost:7001', device: 'd1' };

function fixture(options: { readOnly?: boolean; saveOk?: () => boolean; saveGate?: () => Promise<void> } = {}) {
  const themes: string[] = [];
  const saved: SettingsValue[] = [];
  const published: SettingsViewValue[] = [];
  const deps: SettingsDeps = {
    initial,
    readOnly: options.readOnly ?? false,
    normalize: (candidate) => {
      const value = candidate as SettingsValue;
      if (!['system', 'light', 'dark'].includes(value.appearance.theme)) throw new Error('invalid theme');
      return value;
    },
    save: async (value) => { await options.saveGate?.(); saved.push(value); return options.saveOk?.() ?? true; },
    applyTheme: (theme) => { themes.push(theme); },
    publish: (view) => { published.push(view); },
    log: { info: () => {} },
  };
  return { themes, saved, published, app: createSettingsApplication(deps) };
}

describe('settings application', () => {
  it('applies the initial theme and starts at revision 0', () => {
    const f = fixture();
    expect(f.themes).toEqual(['system']);
    expect(f.app.view()).toEqual({ settings: initial, readOnly: false, revision: 0 });
  });

  it('merges a patch section, applies the theme, publishes and saves', async () => {
    const f = fixture();
    const view = await f.app.update({ appearance: { theme: 'dark' } });
    expect(view.revision).toBe(1);
    expect(view.settings.appearance.theme).toBe('dark');
    expect(f.themes).toEqual(['system', 'dark']);
    expect(f.published).toEqual([view]);
    expect(f.saved).toEqual([view.settings]);
  });

  it('a patch that changes nothing neither bumps the revision nor writes', async () => {
    const f = fixture();
    const view = await f.app.update({ appearance: { theme: 'system' } });
    expect(view.revision).toBe(0);
    expect(f.saved).toEqual([]);
    expect(f.published).toEqual([]);
  });

  it('an ordinary failed save keeps the change in memory, publishes it and rejects as not saved', async () => {
    const f = fixture({ saveOk: () => false });
    await expect(f.app.update({ appearance: { theme: 'light' } })).rejects.toBeInstanceOf(SettingsNotSavedError);
    expect(f.app.view()).toMatchObject({ revision: 1, settings: { appearance: { theme: 'light' } } });
    expect(f.published).toHaveLength(1);
    expect(f.themes.at(-1)).toBe('light');
  });

  it('setChat failing to save is the same: in effect for this run, reported to the caller', async () => {
    const f = fixture({ saveOk: () => false });
    await expect(f.app.setChat(alice)).rejects.toBeInstanceOf(SettingsNotSavedError);
    expect(f.app.view().settings.chat).toEqual(alice);
  });

  it('a read-only session applies and publishes changes without ever reporting a save failure', async () => {
    const f = fixture({ readOnly: true, saveOk: () => false });
    const view = await f.app.update({ appearance: { theme: 'dark' } });
    expect(view).toMatchObject({ readOnly: true, revision: 1 });
    await expect(f.app.setChat(alice)).resolves.toMatchObject({ revision: 2 });
  });

  it('a candidate the schema rejects changes nothing', async () => {
    const f = fixture();
    await expect(f.app.update({ appearance: { theme: 'neon' as never } })).rejects.toThrow('invalid theme');
    expect(f.app.view().revision).toBe(0);
    expect(f.saved).toEqual([]);
    // The queue survives the failure.
    await expect(f.app.update({ appearance: { theme: 'dark' } })).resolves.toMatchObject({ revision: 1 });
  });

  it('serialises concurrent updates in call order, each saved after the previous settles', async () => {
    let release!: () => void;
    let first = true;
    const f = fixture({ saveGate: async () => { if (first) { first = false; await new Promise<void>((resolve) => { release = resolve; }); } } });
    const a = f.app.update({ appearance: { theme: 'dark' } });
    const b = f.app.setChat(alice);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.saved).toEqual([]);
    release();
    const [viewA, viewB] = await Promise.all([a, b]);
    expect([viewA.revision, viewB.revision]).toEqual([1, 2]);
    expect(f.saved.map((s) => s.chat?.user ?? null)).toEqual([null, 'alice']);
    expect(viewB.settings).toEqual({ appearance: { theme: 'dark' }, chat: alice });
  });
});

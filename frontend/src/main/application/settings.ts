import { SettingsNotSavedError, type SettingsPatchValue, type SettingsValue, type SettingsViewValue } from '../../shared/domain/settings-domain';
import type { SettingsApplication, SettingsDeps } from './settings-ports';

function changedSections(before: SettingsValue, after: SettingsValue): string[] {
  return (Object.keys(after) as (keyof SettingsValue)[]).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

export function createSettingsApplication(deps: SettingsDeps): SettingsApplication {
  let settings = deps.initial;
  let revision = 0;
  deps.applyTheme(settings.appearance.theme);

  const view = (): SettingsViewValue => ({ settings, readOnly: deps.readOnly, revision });

  // Each section in a patch is merged into its current section; the adapter's schema decides what a page may touch.
  function merge(patch: SettingsPatchValue): SettingsValue {
    const next: Record<string, unknown> = { ...settings };
    for (const [section, values] of Object.entries(patch)) next[section] = { ...((settings as unknown as Record<string, object>)[section] ?? {}), ...values };
    return deps.normalize(next);
  }

  async function commit(next: SettingsValue): Promise<SettingsViewValue> {
    const sections = changedSections(settings, next);
    if (sections.length === 0) return view();
    settings = next;
    revision += 1;
    deps.applyTheme(settings.appearance.theme);
    deps.log.info('settings.updated', { sections, persisted: !deps.readOnly });
    const current = view();
    deps.publish(current);
    const persisted = await deps.save(settings);
    // A read-only session is a state the view already carries; a failed write is news to the caller.
    if (!persisted && !deps.readOnly) throw new SettingsNotSavedError();
    return current;
  }

  let tail: Promise<unknown> = Promise.resolve();
  function serial(work: () => Promise<SettingsViewValue>): Promise<SettingsViewValue> {
    const run = tail.then(work);
    tail = run.catch(() => undefined);
    return run;
  }

  return {
    view,
    update: (patch) => serial(() => commit(merge(patch))),
    setChat: (chat) => serial(() => commit(deps.normalize({ ...settings, chat }))),
  };
}

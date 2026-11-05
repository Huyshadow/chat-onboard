import { describe, expect, it } from 'vitest';
import { createDraftCoordinator, DRAFT_DEBOUNCE_MS } from '../../src/renderer/features/chat/application/drafts';
import { createFakeScheduler } from '../helpers/fake-scheduler';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function fixture(options: { stored?: string; store?: boolean; initial?: string } = {}) {
  const clock = createFakeScheduler();
  const saved: string[] = [];
  const published: string[] = [];
  const gate = deferred<string>();
  const store = options.store === false ? null : {
    loadDraft: () => (options.stored === undefined ? gate.promise : Promise.resolve(options.stored)),
    saveDraft: async (_identity: string, _convId: number, text: string) => { saved.push(text); },
  };
  const coordinator = createDraftCoordinator({ identity: 'bob@s', convId: 1, store, initial: options.initial ?? '', schedule: clock.schedule, publish: (t) => published.push(t) });
  return { coordinator, clock, saved, published, gate };
}

describe('draft coordinator', () => {
  it('publishes a stored draft into an empty composer', async () => {
    const f = fixture({ stored: 'hello' });
    await f.coordinator.load();
    expect(f.published).toEqual(['hello']);
  });

  it('never overwrites text typed before the store answered', async () => {
    const f = fixture();
    const loading = f.coordinator.load();
    f.coordinator.edit('typed');
    f.gate.resolve('stored');
    await loading;
    expect(f.published).toEqual([]);
    f.clock.advance(1000);
    expect(f.saved).toEqual([]);
    await f.coordinator.dispose();
    expect(f.saved).toEqual(['typed']);
  });

  it('saves 300 ms after the last keystroke, once', async () => {
    const f = fixture({ stored: '' });
    await f.coordinator.load();
    f.coordinator.edit('a');
    f.clock.advance(DRAFT_DEBOUNCE_MS - 1);
    f.coordinator.edit('ab');
    f.clock.advance(DRAFT_DEBOUNCE_MS - 1);
    expect(f.saved).toEqual([]);
    f.clock.advance(1);
    expect(f.saved).toEqual(['ab']);
  });

  it('flushes the latest text on dispose without waiting for the debounce', async () => {
    const f = fixture({ stored: '' });
    await f.coordinator.load();
    f.coordinator.edit('last words');
    await f.coordinator.dispose();
    expect(f.saved).toEqual(['last words']);
    f.clock.advance(1000);
    expect(f.saved).toEqual(['last words']);
  });

  it('a disposed run never marks the draft loaded or saves the empty composer (StrictMode)', async () => {
    const f = fixture();
    const loading = f.coordinator.load();
    await f.coordinator.dispose();
    f.gate.resolve('stored');
    await loading;
    expect(f.published).toEqual([]);
    expect(f.saved).toEqual([]);
  });

  it('without a store nothing is loaded or saved', async () => {
    const f = fixture({ store: false });
    await f.coordinator.load();
    f.coordinator.edit('x');
    f.clock.advance(1000);
    await f.coordinator.dispose();
    expect(f.saved).toEqual([]);
    expect(f.published).toEqual([]);
  });

  it('saving an emptied composer is still a save, so a sent draft does not come back', async () => {
    const f = fixture({ stored: 'old' });
    await f.coordinator.load();
    f.coordinator.edit('');
    await f.coordinator.dispose();
    expect(f.saved).toEqual(['']);
  });
});

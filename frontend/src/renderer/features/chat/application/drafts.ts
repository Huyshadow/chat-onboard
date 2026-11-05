import type { ChatCachePort } from './chat-access';

/** Typing is saved this long after the last keystroke. */
export const DRAFT_DEBOUNCE_MS = 300;

export interface DraftDeps {
  identity: string;
  convId: number;
  /** null while the cache is unavailable: nothing is loaded or saved, as the composer still works. */
  store: Pick<ChatCachePort, 'loadDraft' | 'saveDraft'> | null;
  /** Text already in the composer when the coordinator is (re)created. */
  initial: string;
  schedule(fn: () => void, ms: number): () => void;
  /** Called only when a loaded draft replaces the composer text. */
  publish(text: string): void;
}

export interface DraftCoordinator {
  load(): Promise<void>;
  edit(text: string): void;
  dispose(): Promise<void>;
}

export function createDraftCoordinator(deps: DraftDeps): DraftCoordinator {
  const { store, identity, convId } = deps;
  let text = deps.initial;
  let loaded = false;
  let disposed = false;
  let cancelSave: (() => void) | null = null;

  const scheduleSave = () => {
    cancelSave?.();
    cancelSave = deps.schedule(() => {
      cancelSave = null;
      void store?.saveDraft(identity, convId, text);
    }, DRAFT_DEBOUNCE_MS);
  };

  return {
    async load() {
      if (!store) return;
      const stored = await store.loadDraft(identity, convId);
      // A run that was already disposed (StrictMode runs effects twice) must not mark the draft loaded:
      // the live run would then skip it and the disposal would save the empty composer over it.
      if (disposed) return;
      // Never overwrite what was typed before the store answered.
      if (!loaded && text === '' && stored !== '') {
        text = stored;
        deps.publish(stored);
        scheduleSave();
      }
      loaded = true;
    },
    edit(next) {
      text = next;
      if (loaded) scheduleSave();
    },
    async dispose() {
      disposed = true;
      cancelSave?.();
      cancelSave = null;
      // Leaving the conversation must not drop the last 300 ms of typing.
      if (loaded) await store?.saveDraft(identity, convId, text);
    },
  };
}

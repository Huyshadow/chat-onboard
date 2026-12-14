/** Typing is saved this long after the last keystroke. */
export const DRAFT_DEBOUNCE_MS = 300;

/** Where drafts live: the chat database, one row per conversation. A failed load reads as no draft. */
export interface DraftStore {
  load(convId: number): Promise<string>;
  save(convId: number, text: string): Promise<void>;
}

export interface DraftDeps {
  convId: number;
  store: DraftStore;
  /** Text already in the composer when the coordinator is (re)created. */
  initial: string;
  schedule(fn: () => void, ms: number): () => void;
  /** Called only when a loaded draft replaces the composer text. */
  publish(text: string): void;
}

export interface DraftCoordinator {
  load(): Promise<void>;
  edit(text: string): void;
  /**
   * Send pressed: saves `text` now (no debounce) so a crash before the message row commits brings it back, then empties
   * without saving: the empty draft is never written for a send, the DAL drops the draft when the row commits.
   */
  send(text: string): Promise<void>;
  dispose(): Promise<void>;
}

export function createDraftCoordinator(deps: DraftDeps): DraftCoordinator {
  const { store, convId } = deps;
  let text = deps.initial;
  let loaded = false;
  let disposed = false;
  let cancelSave: (() => void) | null = null;
  // Text not saved yet. Disposal saves only that, so leaving right after a send never writes the empty box.
  let dirty = false;

  const scheduleSave = () => {
    cancelSave?.();
    cancelSave = deps.schedule(() => {
      cancelSave = null;
      dirty = false;
      void store.save(convId, text);
    }, DRAFT_DEBOUNCE_MS);
  };

  return {
    async load() {
      const stored = await store.load(convId);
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
      dirty = true;
      if (loaded) scheduleSave();
    },
    async send(sent) {
      cancelSave?.();
      cancelSave = null;
      dirty = false;
      const saved = store.save(convId, sent);
      text = '';
      await saved;
    },
    async dispose() {
      disposed = true;
      cancelSave?.();
      cancelSave = null;
      // Leaving the conversation must not drop the last 300 ms of typing.
      if (loaded && dirty) await store.save(convId, text);
    },
  };
}

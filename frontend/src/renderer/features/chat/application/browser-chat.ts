import type { ChatViewAction, ChatViewMessage, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserChatAccess } from './chat-access';

export type BrowserAction =
  | { type: 'configure'; user: string }
  | { type: 'send'; body: string }
  /** `body` is the caption (the draft); the file is the pick, queued by the Worker. */
  | { type: 'sendFile'; file: File; body: string }
  | { type: 'discard'; clientMsgId: string }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'react'; convId: number; seq: number; reactId: string; effect?: 'big' }
  | { type: 'clearReacts'; convId: number; seq: number }
  | { type: 'markReactionPlayed'; convId: number; seq: number; rev: number }
  | { type: 'signOut' };

/** How much of an upload the Worker has sent; the same shape the thread draws a bar from. */
export interface BrowserUploadProgress {
  done: number;
  total: number;
}

export interface BrowserChatView {
  snapshot: ChatViewSnapshot;
  /** Every message the page holds, all conversations. */
  loaded: readonly ChatViewMessage[];
  /** Nothing is selected until the person picks a conversation. */
  selected: number | undefined;
  error: string | null;
  outage: string | null;
  busy: boolean;
  /** By clientMsgId, for the rows still uploading. A new map on every change. */
  progress: ReadonlyMap<string, BrowserUploadProgress>;
  /** The open chat may have rows older than those shown: "Load older" is offered (G7). */
  hasOlder: boolean;
}

export interface BrowserChatDeps {
  access: BrowserChatAccess;
  signedOut: ChatViewSnapshot;
  publish(view: BrowserChatView): void;
  newRequestKey(): string;
  /** The conversations the account directory lists: one the worker has not heard of yet (a new chat) is still real. */
  directoryIds(): ReadonlySet<number>;
  initialSelected?: number;
  /** The words for an error code the Worker answered with (`E_ATTACHMENT_TOO_LARGE`); a message that is not a code is shown as it is. */
  errorText?(code: string): string;
}

export interface BrowserChatCoordinator {
  /** One poll; the caller schedules the next. Skipped while an action runs; a stale answer is dropped. */
  poll(): Promise<void>;
  /** Resolves true when the bridge accepted the action. */
  act(action: BrowserAction): Promise<boolean>;
  /**
   * "Load older" (G7), as the desktop's: the page before the oldest row the open chat shows. `beforeShow` runs right
   * before the rows are published (the thread keeps the reader's line in place). One at a time.
   */
  loadOlder(beforeShow?: () => void): Promise<void>;
  /** Undefined goes back to the list with nothing selected. */
  selectConversation(convId: number | undefined): void;
  dispose(): void;
}

export function createBrowserChatCoordinator(deps: BrowserChatDeps): BrowserChatCoordinator {
  let snapshot = deps.signedOut;
  let selected: number | undefined = deps.initialSelected;
  let error: string | null = null;
  let outage: string | null = null;
  let busy = false;
  let working = false;
  // Bumped by every action and every selection: a poll that began earlier must not replace the newer state.
  let epoch = 0;
  let disposed = false;
  // An uncertain send (a timeout) may still have gone through; retrying the same text reuses its key.
  let sendKey: { convId: number; body: string; requestKey: string } | null = null;
  // The same for a file: retrying the same pick (the same File object) reuses its key, so a retry after a timeout cannot queue it twice.
  let fileKey: { convId: number; body: string; file: File; requestKey: string } | null = null;
  let progress: ReadonlyMap<string, BrowserUploadProgress> = new Map();
  // Text sends drawn the moment Send is pressed, while the Worker saves and sends them (proposal, send flow: draw, save
  // and SEND at once). Each stays until the page holds the Worker's row with its request key, which then takes its
  // place under the same React key. The send's answer can come before that row: dropping the bubble then left a gap,
  // and the row came back as a new node (the flicker on every send).
  let drawn: ChatViewMessage[] = [];

  const arrived = () => new Set(snapshot.messages.map((m) => m.requestKey).filter((k) => k !== undefined));
  const shown = () => {
    const keys = arrived();
    const waiting = drawn.filter((d) => !keys.has(d.requestKey!));
    return waiting.length > 0 ? { ...snapshot, messages: [...snapshot.messages, ...waiting] } : snapshot;
  };
  // Chats whose server said nothing older is left; and the "Load older" in flight.
  const olderDone = new Set<number>();
  let olderRunning: Promise<void> | null = null;
  const oldestShown = (view: ChatViewSnapshot): number | null => {
    let oldest: number | null = null;
    for (const m of view.messages) if (m.convId === selected && m.seq !== null && (oldest === null || m.seq < oldest)) oldest = m.seq;
    return oldest;
  };
  const hasOlder = (view: ChatViewSnapshot) => {
    if (selected === undefined || !deps.access.older || olderDone.has(selected)) return false;
    const oldest = oldestShown(view);
    return oldest !== null && oldest > 1;
  };
  const publish = () => {
    const view = shown();
    deps.publish({ snapshot: view, loaded: deps.access.loaded(), selected, error, outage, busy, progress, hasOlder: hasOlder(view) });
  };
  const apply = (next: ChatViewSnapshot) => {
    snapshot = next;
    if (drawn.length > 0) {
      const keys = arrived();
      drawn = drawn.filter((d) => !keys.has(d.requestKey!));
    }
    // Progress belongs to a message that is still uploading; once it is queued, sent or dropped the bar is gone.
    // Every conversation counts, not only the selected one: a file keeps uploading while another chat is open.
    const uploading = new Set(deps.access.loaded().filter((m) => m.state === 'uploading').map((m) => m.key));
    if ([...progress.keys()].some((key) => !uploading.has(key))) progress = new Map([...progress].filter(([key]) => uploading.has(key)));
    // A selection stays while either source knows it, and is cleared (never moved to another chat) when neither does.
    if (selected !== undefined && !next.conversations.includes(selected) && !deps.directoryIds().has(selected)) selected = undefined;
  };
  const message = (err: unknown, fallback: string) => {
    const text = err instanceof Error ? err.message : fallback;
    return deps.errorText && /^E_[A-Z_]+$/.test(text) ? deps.errorText(text) : text;
  };
  const stopProgress = deps.access.onProgress?.(({ clientMsgId, done, total }) => {
    if (disposed) return;
    const next = new Map(progress);
    if (done >= total) next.delete(clientMsgId);
    else next.set(clientMsgId, { done, total });
    progress = next;
    publish();
  });

  return {
    async poll() {
      if (working || disposed) return;
      const started = epoch;
      try {
        const next = await deps.access.snapshot(selected);
        if (disposed || started !== epoch) return;
        apply(next);
        outage = null;
      } catch (err) {
        if (disposed || started !== epoch) return;
        outage = message(err, 'Bridge unavailable.');
      }
      publish();
    },
    async act(action) {
      if (disposed) return false;
      // A receiver play's mark (spec 5.6) has its own path: fire and forget, never refused for a running action,
      // and never shown (no busy, no error). Its answer is not applied: the Worker's `messageReacts` post carries
      // the change, and a late snapshot must not replace a newer one. A refused mark may play once more later.
      if (action.type === 'markReactionPlayed') {
        void deps.access.action(action, selected).catch(() => undefined);
        return true;
      }
      // A tap is best effort, like the desktop's: never refused for a running action and never busy, so a quick run
      // of taps does not flip every row's picker and the composer on each one. Its answer is applied, as that is
      // when the page sees the Worker's `messageReacts`, unless the reader has moved to another conversation.
      if (action.type === 'react' || action.type === 'clearReacts') {
        const started = selected;
        if (error !== null) {
          error = null;
          publish();
        }
        try {
          const next = await deps.access.action(action, selected);
          if (disposed || selected !== started) return true;
          apply(next);
          outage = null;
          publish();
          return true;
        } catch (err) {
          if (disposed) return false;
          error = message(err, 'Chat request failed.');
          publish();
          return false;
        }
      }
      if (working) return false;
      let wire: ChatViewAction;
      if (action.type === 'send') {
        if (selected === undefined) return false;
        if (!sendKey || sendKey.convId !== selected || sendKey.body !== action.body) sendKey = { convId: selected, body: action.body, requestKey: deps.newRequestKey() };
        wire = { type: 'send', ...sendKey };
        const { requestKey } = sendKey;
        drawn = [...drawn.filter((d) => d.requestKey !== requestKey), { key: `l:${requestKey}`, requestKey, convId: selected, seq: null, sender: snapshot.user ?? '', body: action.body, ts: Date.now(), state: 'pending', attachment: null }];
      } else if (action.type === 'sendFile') {
        if (selected === undefined) return false;
        if (!fileKey || fileKey.convId !== selected || fileKey.body !== action.body || fileKey.file !== action.file) {
          fileKey = { convId: selected, body: action.body, file: action.file, requestKey: deps.newRequestKey() };
        }
        wire = { type: 'sendFile', convId: fileKey.convId, body: fileKey.body, requestKey: fileKey.requestKey, file: fileKey.file };
      } else wire = action;
      working = true;
      epoch++;
      busy = true;
      error = null;
      publish();
      try {
        const next = await deps.access.action(wire, selected);
        if (disposed) return false;
        apply(next);
        outage = null;
        if (action.type === 'signOut' || action.type === 'configure' || action.type === 'send') sendKey = null;
        if (action.type === 'signOut' || action.type === 'configure') { drawn = []; olderDone.clear(); }
        if (action.type === 'signOut' || action.type === 'configure' || action.type === 'sendFile') fileKey = null;
        return true;
      } catch (err) {
        if (!disposed) error = message(err, 'Chat request failed.');
        // A refused send was not saved: its bubble goes.
        if (wire.type === 'send') {
          const { requestKey } = wire;
          drawn = drawn.filter((d) => d.requestKey !== requestKey);
        }
        return false;
      } finally {
        working = false;
        busy = false;
        if (!disposed) publish();
      }
    },
    loadOlder(beforeShow) {
      if (olderRunning) return olderRunning;
      const older = deps.access.older;
      const convId = selected;
      const before = oldestShown(snapshot);
      if (disposed || !older || convId === undefined || before === null || !hasOlder(snapshot)) return Promise.resolve();
      olderRunning = (async () => {
        try {
          const { more } = await older(convId, before);
          if (disposed) return;
          if (!more) olderDone.add(convId);
          // The rows joined the bridge's view: read it again so they show.
          const next = await deps.access.snapshot(selected);
          if (disposed) return;
          if (selected === convId) beforeShow?.();
          apply(next);
        } catch (err) {
          if (!disposed) error = message(err, 'Chat request failed.');
        } finally {
          olderRunning = null;
          if (!disposed) publish();
        }
      })();
      return olderRunning;
    },
    selectConversation(convId) {
      selected = convId;
      sendKey = null;
      fileKey = null;
      // A poll already in flight asked for the previous conversation; its answer must not replace this one.
      epoch++;
      publish();
    },
    dispose() {
      disposed = true;
      stopProgress?.();
    },
  };
}

import type { ChatViewAction, ChatViewMessage, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserChatAccess } from './chat-access';

export type BrowserAction =
  | { type: 'configure'; user: string }
  | { type: 'send'; body: string }
  /** `body` is the caption (the draft); the file is the pick, queued by the Worker. */
  | { type: 'sendFile'; file: File; body: string }
  | { type: 'discard'; clientMsgId: string }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'react'; convId: number; seq: number; reactId: string }
  | { type: 'clearReacts'; convId: number; seq: number }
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
}

export interface BrowserChatDeps {
  access: BrowserChatAccess;
  signedOut: ChatViewSnapshot;
  publish(view: BrowserChatView): void;
  /** A key for an attach, so a retry after a timeout cannot queue the same pick twice. */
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
  // An uncertain send (a timeout) may still have gone through; retrying the same text repeats its clientMsgId.
  let sendKey: { convId: number; body: string; clientMsgId: string } | null = null;
  // The same for a file: retrying the same pick (the same File object) reuses its key, so a retry after a timeout cannot queue it twice.
  let fileKey: { convId: number; body: string; file: File; requestKey: string } | null = null;
  let progress: ReadonlyMap<string, BrowserUploadProgress> = new Map();
  // Text sends drawn the moment Send is pressed, while the Worker saves and sends them. As in Zalo PC the id comes
  // first: the Worker mints the clientMsgId, the bubble is drawn under it, then saved and sent. Each stays until the
  // page holds the Worker's row with that id, which then takes its place under the same React key. The send's answer
  // can come before that row: dropping the bubble then left a gap, and the row came back as a new node (the flicker).
  let drawn: ChatViewMessage[] = [];

  const arrived = () => new Set(snapshot.messages.map((m) => m.key));
  const shown = () => {
    const keys = arrived();
    const waiting = drawn.filter((d) => !keys.has(d.key));
    return waiting.length > 0 ? { ...snapshot, messages: [...snapshot.messages, ...waiting] } : snapshot;
  };
  const publish = () => deps.publish({ snapshot: shown(), loaded: deps.access.loaded(), selected, error, outage, busy, progress });
  const apply = (next: ChatViewSnapshot) => {
    snapshot = next;
    if (drawn.length > 0) {
      const keys = arrived();
      drawn = drawn.filter((d) => !keys.has(d.key));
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

  const bubble = (clientMsgId: string, convId: number, body: string): ChatViewMessage =>
    ({ key: clientMsgId, convId, seq: null, sender: snapshot.user ?? '', body, ts: Number(clientMsgId), state: 'pending', attachment: null });

  async function send(body: string): Promise<boolean> {
    const convId = selected;
    if (convId === undefined || working || disposed) return false;
    working = true;
    epoch++;
    busy = true;
    error = null;
    publish();
    try {
      if (!sendKey || sendKey.convId !== convId || sendKey.body !== body) sendKey = { convId, body, clientMsgId: await deps.access.newId() };
      if (disposed) return false;
      const { clientMsgId } = sendKey;
      drawn = [...drawn.filter((d) => d.key !== clientMsgId), bubble(clientMsgId, convId, body)];
      publish();
      try {
        const sent = await deps.access.send({ type: 'send', convId, body, clientMsgId }, convId);
        if (disposed) return false;
        // The Worker no longer knew the id (its session reopened): the text went under a new one.
        if (sent.clientMsgId !== clientMsgId) drawn = [...drawn.filter((d) => d.key !== clientMsgId), bubble(sent.clientMsgId, convId, body)];
        apply(sent.snapshot);
        outage = null;
        sendKey = null;
        return true;
      } catch (err) {
        // A refused send was not saved: its bubble goes.
        drawn = drawn.filter((d) => d.key !== clientMsgId);
        throw err;
      }
    } catch (err) {
      if (!disposed) error = message(err, 'Chat request failed.');
      return false;
    } finally {
      working = false;
      busy = false;
      if (!disposed) publish();
    }
  }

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
      if (working || disposed) return false;
      if (action.type === 'send') return send(action.body);
      let wire: ChatViewAction;
      if (action.type === 'sendFile') {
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
        if (action.type === 'signOut' || action.type === 'configure') { sendKey = null; drawn = []; }
        if (action.type === 'signOut' || action.type === 'configure' || action.type === 'sendFile') fileKey = null;
        return true;
      } catch (err) {
        if (!disposed) error = message(err, 'Chat request failed.');
        return false;
      } finally {
        working = false;
        busy = false;
        if (!disposed) publish();
      }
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

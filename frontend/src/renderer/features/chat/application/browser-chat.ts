import type { ChatViewAction, ChatViewMessage, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { BrowserChatAccess } from './chat-access';

export type BrowserAction =
  | { type: 'configure'; user: string }
  | { type: 'send'; body: string }
  | { type: 'retry'; clientMsgId: string }
  | { type: 'signOut' };

export interface BrowserChatView {
  snapshot: ChatViewSnapshot;
  /** Every message the page holds, all conversations. */
  loaded: readonly ChatViewMessage[];
  /** Nothing is selected until the person picks a conversation. */
  selected: number | undefined;
  error: string | null;
  outage: string | null;
  busy: boolean;
}

export interface BrowserChatDeps {
  access: BrowserChatAccess;
  signedOut: ChatViewSnapshot;
  publish(view: BrowserChatView): void;
  newRequestKey(): string;
  /** The conversations the account directory lists: one the worker has not heard of yet (a new chat) is still real. */
  directoryIds(): ReadonlySet<number>;
  initialSelected?: number;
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
  // An uncertain send (a timeout) may still have gone through; retrying the same text reuses its key.
  let sendKey: { convId: number; body: string; requestKey: string } | null = null;

  const publish = () => deps.publish({ snapshot, loaded: deps.access.loaded(), selected, error, outage, busy });
  const apply = (next: ChatViewSnapshot) => {
    snapshot = next;
    // A selection stays while either source knows it, and is cleared (never moved to another chat) when neither does.
    if (selected !== undefined && !next.conversations.includes(selected) && !deps.directoryIds().has(selected)) selected = undefined;
  };
  const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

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
      let wire: ChatViewAction;
      if (action.type === 'send') {
        if (selected === undefined) return false;
        if (!sendKey || sendKey.convId !== selected || sendKey.body !== action.body) sendKey = { convId: selected, body: action.body, requestKey: deps.newRequestKey() };
        wire = { type: 'send', ...sendKey };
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
      // A poll already in flight asked for the previous conversation; its answer must not replace this one.
      epoch++;
      publish();
    },
    dispose() {
      disposed = true;
    },
  };
}

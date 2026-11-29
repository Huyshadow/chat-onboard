import { mergeReceipts, type ChatViewReceipts } from '@shared/domain/chat-view';
import { CHAT_PAGE } from '@shared/limits';
import type { ChatCachePort, DesktopChatAccess } from './chat-access';
import { fromCache, mergeLatest, oldestSeq, PAGE, prependOlder, trimOldest, type ViewMessage } from './history-model';

/** A burst of changes (a catch-up delivers one per message) reloads the conversation once. */
export const COALESCE_MS = 50;

export interface ConversationState {
  messages: ViewMessage[];
  /** null until the first page says; later only "Load older" can say for history below what is shown. */
  hasMore: boolean | null;
  /** The others' receipts: the status under my last message. Absent until the chat process has said. */
  receipts?: ChatViewReceipts | null;
}

export interface ConversationDeps {
  identity: string;
  convId: number;
  history: DesktopChatAccess['history'];
  read: DesktopChatAccess['read'];
  cache: Pick<ChatCachePort, 'recent' | 'putMessages'> | null;
  /** Shown state to continue from when the same conversation is re-wired (for instance when the cache opens). */
  initial: ConversationState;
  visible: boolean;
  page: { visible(): boolean; onVisible(listener: () => void): () => void };
  scroll: { atBottom(): boolean; captureAnchor(): void };
  trailing(fn: () => void, ms: number): { (): void; cancel(): void };
  publish(state: ConversationState): void;
  onError(code: string): void;
}

/**
 * The bubble of a text send, drawn the moment Send is pressed instead of after the chat process has saved it and the
 * page has been read again (proposal, send flow: draw, save and SEND at once).
 */
export interface LocalSends {
  /** Draws the bubble as sending, keyed by the send's request key. */
  sending(requestKey: string, body: string): void;
  /** The chat process saved it: the bubble takes the id, and leaves once a page shows that row. */
  saved(requestKey: string, clientMsgId: string): void;
  /** The send was refused; the Composer keeps the text, so the bubble goes. */
  refused(requestKey: string): void;
}

export interface ConversationCoordinator extends LocalSends {
  load(): Promise<void>;
  loadOlder(): Promise<void>;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export function createConversationCoordinator(deps: ConversationDeps): ConversationCoordinator {
  const { convId, identity } = deps;
  let messages = deps.initial.messages;
  let hasMore = deps.initial.hasMore;
  let receipts = deps.initial.receipts ?? null;
  let visible = deps.visible;
  let disposed = false;
  let started = false;
  let generation = 0;
  let loadingOlder = false;
  // Changes arrived while nobody could see them: the next time someone can, the page is reloaded once.
  let stale = false;
  // A page landed that nobody could see (another tab, or a hidden window): it is read once someone can.
  let unread = false;
  const subscriptions: (() => void)[] = [];
  // Bubbles drawn at Send, kept apart from the pages so a merge never mistakes them for history. They sort after
  // everything, as the newest unsent rows do.
  let locals: ViewMessage[] = [];

  // A bubble leaves once the page carries its row (pending in the outbox, or already sent).
  const dropShown = () => {
    const shown = new Set(messages.flatMap((m) => (m.clientMsgId !== null ? [m.clientMsgId] : [])));
    locals = locals.filter((l) => l.clientMsgId === null || !shown.has(l.clientMsgId));
  };
  const publish = () => deps.publish({ messages: locals.length > 0 ? [...messages, ...locals] : messages, hasMore, ...(receipts && { receipts }) });
  const seen = () => visible && deps.page.visible();
  const markReadIfSeen = () => {
    if (seen()) {
      unread = false;
      void deps.read.markRead(convId);
    } else unread = true;
  };

  const fetchLatest = async () => {
    const gen = ++generation;
    // A RECEIPT reaches the page as a change, like a message: each reload reads both.
    const asked = deps.read.receipts?.(convId);
    // A reaction changes a row without a new seq: the reload covers every sent row shown (up to one DAL page), so a saved
    // set on an older message reaches the screen too.
    const shown = messages.reduce((n, m) => (m.seq !== null ? n + 1 : n), 0);
    const res = await deps.history.messages({ convId, limit: Math.min(CHAT_PAGE, Math.max(PAGE, shown)) });
    const got = await asked;
    if (disposed || gen !== generation) return;
    if (got?.ok) receipts = mergeReceipts(receipts, got.data.receipts);
    if (!res.ok) {
      deps.onError(res.error.code);
      return;
    }
    const { messages: merged, gap } = mergeLatest(messages, res.data.messages);
    // Only trim while the reader is at the bottom; someone scrolled up is reading those messages.
    const { messages: kept, trimmed } = deps.scroll.atBottom() ? trimOldest(merged) : { messages: merged, trimmed: false };
    messages = kept;
    // A page's hasMore speaks for history below that page. Once older messages are shown beneath it, only
    // "Load older" knows whether more remain below those.
    const pageOnly = oldestSeq(merged) === oldestSeq(res.data.messages);
    if (trimmed || gap) hasMore = true;
    else if (hasMore === null || pageOnly) hasMore = hasMore === true || res.data.hasMore;
    dropShown();
    publish();
    void deps.cache?.putMessages(identity, res.data.messages);
    if (!visible) stale = true;
    markReadIfSeen();
  };

  const catchUp = () => {
    if (stale) {
      stale = false;
      void fetchLatest();
    } else if (unread) markReadIfSeen();
  };

  return {
    async load() {
      if (started || disposed) return;
      started = true;
      // Paint from the cache first; the chat process's answer replaces it a moment later.
      void deps.cache?.recent(identity, convId, PAGE).then((cached) => {
        if (!disposed && cached.length > 0 && messages.length === 0) {
          messages = cached.map(fromCache);
          publish();
        }
      });
      const reload = deps.trailing(() => void fetchLatest(), COALESCE_MS);
      // The Chat tab stays mounted while another tab shows, and document visibility is per window: reloading,
      // caching and marking read there would be work for nobody and would mark unseen messages read.
      subscriptions.push(
        () => reload.cancel(),
        deps.history.onChanged((event) => {
          if (event.convId !== convId) return;
          if (visible) reload();
          else stale = true;
        }),
        deps.page.onVisible(() => {
          if (seen()) markReadIfSeen();
        }),
      );
      await fetchLatest();
      // G7: a chat with no history yet (history_from NULL, a new device or a too_far reload) gets its newest page from
      // the server in the chat process; the change that follows the save reloads this page.
      void deps.history.fromServer?.({ convId, older: false }).catch(() => undefined);
    },
    async loadOlder() {
      const before = oldestSeq(messages);
      if (disposed || before === null || loadingOlder) return;
      loadingOlder = true;
      let res = await deps.history.messages({ convId, beforeSeq: before, limit: PAGE });
      // The stored rows ran out: the chat process loads the page before them from the server (G7), then it is read here.
      if (res.ok && res.data.messages.length < PAGE && deps.history.fromServer && !disposed) {
        const got = await deps.history.fromServer({ convId, older: true, beforeSeq: before }).catch(() => null);
        if (got?.ok && got.data.loaded > 0 && !disposed) res = await deps.history.messages({ convId, beforeSeq: before, limit: PAGE });
      }
      loadingOlder = false;
      if (disposed) return;
      if (!res.ok) {
        deps.onError(res.error.code);
        return;
      }
      deps.scroll.captureAnchor();
      messages = prependOlder(messages, res.data.messages);
      hasMore = res.data.hasMore;
      publish();
    },
    setVisible(next) {
      visible = next;
      if (visible && !disposed) catchUp();
    },
    sending(requestKey, body) {
      // A retry of a send that timed out reuses its request key: still one bubble.
      if (disposed || locals.some((l) => l.localKey === requestKey)) return;
      locals = [...locals, { convId, seq: null, clientMsgId: null, sender: identity, body, ts: Date.now(), mine: true, state: 'pending', attachment: null, localKey: requestKey }];
      publish();
    },
    saved(requestKey, clientMsgId) {
      if (disposed) return;
      locals = locals.map((l) => (l.localKey === requestKey ? { ...l, clientMsgId } : l));
      // The page that followed the save may have come back first.
      dropShown();
      publish();
    },
    refused(requestKey) {
      if (disposed || !locals.some((l) => l.localKey === requestKey)) return;
      locals = locals.filter((l) => l.localKey !== requestKey);
      publish();
    },
    dispose() {
      disposed = true;
      for (const stop of subscriptions.splice(0)) stop();
    },
  };
}

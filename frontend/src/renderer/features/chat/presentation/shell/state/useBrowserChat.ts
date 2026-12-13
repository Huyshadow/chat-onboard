import { useCallback, useEffect, useRef, useState } from 'react';
import { SIGNED_OUT } from '@shared/web-chat';
import type { BrowserChatAccess } from '@renderer/features/chat/application/access/chat-access';
import { chatMessageFor } from '../../shared/ui-copy';
import { toastFor, type Toast } from '../../thread/status/send-status';
import { useToasts } from '../../thread/status/useToasts';
import { createBrowserChatCoordinator, type BrowserAction, type BrowserChatCoordinator, type BrowserChatView } from '@renderer/features/chat/application/access/browser-chat';

const INITIAL_VIEW: BrowserChatView = { snapshot: SIGNED_OUT, loaded: [], selected: undefined, error: null, outage: null, busy: false, progress: new Map(), hasOlder: false };

export interface BrowserChat {
  view: BrowserChatView;
  coordinator: BrowserChatCoordinator | null;
  act(action: BrowserAction): Promise<boolean>; // the coordinator's, no draft handling
  select(convId: number | undefined): void;
  setDirectoryIds(ids: ReadonlySet<number>): void; // stable identity
  /** "Sending too fast": one toast per chat at a time, gone after 4 s. */
  toasts: readonly Toast[];
}

/** The browser chat as the page sees it: a coordinator for one `access`, its view, and a poll loop that restarts when the
 * selection changes so a newly picked conversation is fetched at once. */
export function useBrowserChat(access: BrowserChatAccess, pollMs: number): BrowserChat {
  const [view, setView] = useState<BrowserChatView>(INITIAL_VIEW);
  const [coordinator, setCoordinator] = useState<BrowserChatCoordinator | null>(null);
  // The conversations the account directory lists; the coordinator keeps a selection while one knows it.
  const directoryIds = useRef<ReadonlySet<number>>(new Set());
  const setDirectoryIds = useCallback((ids: ReadonlySet<number>) => { directoryIds.current = ids; }, []);
  const { toasts, show } = useToasts();

  // A RATE_LIMITED that lasts (R3) is announced like a refused send; a short one only keeps its bubbles 🕒.
  useEffect(() => access.onEngine?.((e) => {
    if (e.type !== 'sendState' || e.sendState === undefined) return;
    const toast = toastFor({ type: 'sendState', convId: e.convId, state: e.sendState, ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }) });
    if (toast) show(toast);
  }), [access, show]);

  useEffect(() => {
    const next = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: setView, directoryIds: () => directoryIds.current, errorText: chatMessageFor,
      sendRefused: (e) => { const toast = toastFor({ type: 'sendRefused', ...e }); if (toast) show(toast); } });
    setCoordinator(next);
    return () => {
      next.dispose();
      setCoordinator(null);
    };
  }, [access, show]);

  const { selected } = view;
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One loop: a poll asked for while one runs (a catalogue update) runs once more when it ends, never alongside it.
    let running = false;
    let again = false;
    async function poll() {
      if (running) {
        again = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      try {
        await coordinator!.poll();
      } finally {
        running = false;
      }
      if (!alive) return;
      if (again) {
        again = false;
        void poll();
        return;
      }
      timer = setTimeout(() => { void poll(); }, pollMs);
    }
    void poll();
    // A saved react part draws at once (the long press at 400 ms reads it), not up to pollMs later.
    const stopReacts = access.onReactsChanged?.(() => { if (alive) void poll(); });
    return () => { alive = false; clearTimeout(timer); stopReacts?.(); };
  }, [coordinator, selected, pollMs, access]);

  const act = useCallback(async (action: BrowserAction) => (coordinator ? coordinator.act(action) : false), [coordinator]);
  const select = useCallback((convId: number | undefined) => coordinator?.selectConversation(convId), [coordinator]);

  return { view, coordinator, act, select, setDirectoryIds, toasts };
}

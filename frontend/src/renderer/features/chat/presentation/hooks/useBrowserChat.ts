import { useCallback, useEffect, useRef, useState } from 'react';
import { SIGNED_OUT } from '@shared/web-chat';
import type { BrowserChatAccess } from '@renderer/features/chat/application/chat-access';
import { chatMessageFor } from '../utils/ui-copy';
import { createBrowserChatCoordinator, type BrowserAction, type BrowserChatCoordinator, type BrowserChatView } from '@renderer/features/chat/application/browser-chat';

const INITIAL_VIEW: BrowserChatView = { snapshot: SIGNED_OUT, loaded: [], selected: undefined, error: null, outage: null, busy: false, progress: new Map(), hasOlder: false };

export interface BrowserChat {
  view: BrowserChatView;
  coordinator: BrowserChatCoordinator | null;
  act(action: BrowserAction): Promise<boolean>; // the coordinator's, no draft handling
  select(convId: number | undefined): void;
  setDirectoryIds(ids: ReadonlySet<number>): void; // stable identity
}

/** The browser chat as the page sees it: a coordinator for one `access`, its view, and a poll loop that restarts when the
 * selection changes so a newly picked conversation is fetched at once. */
export function useBrowserChat(access: BrowserChatAccess, pollMs: number): BrowserChat {
  const [view, setView] = useState<BrowserChatView>(INITIAL_VIEW);
  const [coordinator, setCoordinator] = useState<BrowserChatCoordinator | null>(null);
  // The conversations the account directory lists; the coordinator keeps a selection while one knows it.
  const directoryIds = useRef<ReadonlySet<number>>(new Set());
  const setDirectoryIds = useCallback((ids: ReadonlySet<number>) => { directoryIds.current = ids; }, []);

  useEffect(() => {
    const next = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: setView, newRequestKey: () => crypto.randomUUID(), directoryIds: () => directoryIds.current, errorText: chatMessageFor });
    setCoordinator(next);
    return () => {
      next.dispose();
      setCoordinator(null);
    };
  }, [access]);

  const { selected } = view;
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await coordinator!.poll();
      if (alive) timer = setTimeout(() => { void poll(); }, pollMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [coordinator, selected, pollMs]);

  const act = useCallback(async (action: BrowserAction) => (coordinator ? coordinator.act(action) : false), [coordinator]);
  const select = useCallback((convId: number | undefined) => coordinator?.selectConversation(convId), [coordinator]);

  return { view, coordinator, act, select, setDirectoryIds };
}

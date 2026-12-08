import type { Logger } from '@platform/logger';
import type { FromWorker } from '@shared/web-worker-protocol';
import { createBrowserMediaClient } from '../adapters/media/media-api';
import { openChatSessionStore, type ChatSessionStore } from '../adapters/storage/chat-session-store';
import type { ObserveSwitch } from '@chat/application/reactions/react-observe';
import type { BrowserRuntimeDeps } from './deps';
import type { Holding } from './holding';

/** What one runtime changes over its life: who is signed in, the tenure it holds and what the page shows. */
export interface RuntimeState {
  identity: { user: string; server: string } | null;
  /** Test harness only: the page was opened with ?observe=1, so each session logs its reaction events (set by `attach`). */
  observe: ObserveSwitch | undefined;
  holding: Holding | null;
  /** The conversation the page shows, kept across tenures: a session that starts later still posts its receipts. */
  shownConv: number | null;
  /** True from the moment a lock request is in flight until it settles into holding or elsewhere. */
  acquiring: boolean;
}

/** What the runtime's feature modules share (see browser-runtime.ts): the deps, the mutable state and the page-facing helpers. */
export interface RuntimeContext {
  readonly deps: BrowserRuntimeDeps;
  readonly post: (m: FromWorker) => void;
  readonly locks: LockManager;
  readonly log: Logger;
  readonly schedule: BrowserRuntimeDeps['schedule'];
  readonly now: () => number;
  readonly makeMedia: NonNullable<BrowserRuntimeDeps['createMediaClient']>;
  /** Names this bridge's chat servers in the lock and the local session store: the same account on another bridge is another session. */
  readonly serverLabel: string;
  readonly state: RuntimeState;
  withSessions<T>(work: (sessions: ChatSessionStore) => Promise<T>): Promise<T>;
  status(state: Extract<FromWorker, { type: 'status' }>['state'], extra?: { node?: string | null; message?: string }): void;
  fail(err: unknown, message: string): void;
}

export function createRuntimeContext(deps: BrowserRuntimeDeps): RuntimeContext {
  const { post, locks, idb, log, schedule, now } = deps;
  const status: RuntimeContext['status'] = (state, extra = {}) => post({ type: 'status', state, ...extra });
  return {
    deps, post, locks, log, schedule, now,
    makeMedia: deps.createMediaClient ?? createBrowserMediaClient,
    serverLabel: deps.servers.map((a) => `${a.host}:${a.port}`).join(','),
    state: { identity: null, observe: undefined, holding: null, shownConv: null, acquiring: false },
    async withSessions<T>(work: (sessions: ChatSessionStore) => Promise<T>): Promise<T> {
      const sessions = await openChatSessionStore({ idb, now, newId: deps.newId });
      try { return await work(sessions); } finally { sessions.close(); }
    },
    status,
    fail(err, message) {
      log.error('chat.runtime_failed', { err });
      status('error', { message });
    },
  };
}

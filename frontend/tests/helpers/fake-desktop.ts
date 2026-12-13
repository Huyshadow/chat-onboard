import { vi, type Mock } from 'vitest';
import type { DesktopApi, Unsubscribe } from '../../src/shared/desktop-api';
import type { IpcResult } from '../../src/shared/ipc/errors';

type Fn = (...args: never[]) => unknown;
export type MockedApi<T> = { [K in keyof T]: T[K] extends Fn ? Mock<T[K]> : MockedApi<T[K]> };

type Listeners = {
  settingsChanged: DesktopApi['settings']['onChanged'];
  chatUploadProgress: DesktopApi['chat']['onUploadProgress'];
  chatStatus: DesktopApi['chat']['onStatus'];
  chatChanged: DesktopApi['chat']['onChanged'];
  chatReactEvent: DesktopApi['chat']['onReactEvent'];
  chatReactLibraryChanged: DesktopApi['chat']['onReactLibraryChanged'];
};
type Listener<K extends keyof Listeners> = Parameters<Listeners[K]>[0];

export function ok<T>(data: T): IpcResult<T, never> {
  return { ok: true, data, correlationId: 'test' };
}

export function fail<C extends string>(code: C, retryable = false): IpcResult<never, C> {
  return { ok: false, error: { code, message: code, retryable }, correlationId: 'test' };
}

export const ETAG = 'a'.repeat(64);

function stub<G extends object>(impls: G): MockedApi<G> {
  const mocks: Record<string, Mock> = {};
  for (const [name, impl] of Object.entries(impls)) mocks[name] = vi.fn(impl as Fn);
  return mocks as MockedApi<G>;
}

function createFake() {
  const listeners: { [K in keyof Listeners]: Set<Listener<K>> } = {
    settingsChanged: new Set(),
    chatUploadProgress: new Set(),
    chatStatus: new Set(),
    chatChanged: new Set(),
    chatReactEvent: new Set(),
    chatReactLibraryChanged: new Set(),
  };
  const subscribe =
    <K extends keyof Listeners>(kind: K) =>
    (listener: Listener<K>): Unsubscribe => {
      listeners[kind].add(listener);
      return () => void listeners[kind].delete(listener);
    };
  const unavailable = () => Promise.resolve(fail('E_INTERNAL'));

  const api: MockedApi<DesktopApi> = {
    app: stub<DesktopApi['app']>({
      getInfo: unavailable,
    }),
    perf: stub<DesktopApi['perf']>({ rendererReady: unavailable }),
    settings: stub<DesktopApi['settings']>({
      get: unavailable,
      update: unavailable,
      onChanged: subscribe('settingsChanged'),
    }),
    chat: stub<DesktopApi['chat']>({
      status: unavailable,
      login: unavailable,
      logout: unavailable,
      tryAgain: unavailable,
      searchUsers: unavailable,
      createConversation: unavailable,
      conversationTitles: unavailable,
      presence: unavailable,
      reactPartText: unavailable,
      conversations: unavailable,
      messages: unavailable,
      loadDraft: unavailable,
      saveDraft: unavailable,
      keptTitles: unavailable,
      keepTitles: unavailable,
      search: unavailable,

      send: unavailable,
      markRead: unavailable,
      receipts: unavailable,
      history: unavailable,
      reactBatch: unavailable,
      reactView: unavailable,
      reactPull: unavailable,
      markReactionPlayed: unavailable,
      reactUpload: unavailable,
      reactUploads: unavailable,
      reactDismiss: unavailable,
      reactDelete: unavailable,
      wantReactPart: unavailable,
      prefetchReactParts: unavailable,
      onReactLibraryChanged: subscribe('chatReactLibraryChanged'),
      attach: unavailable,
      saveAttachment: unavailable,
      discard: unavailable,
      retry: unavailable,
      resetData: unavailable,
      onUploadProgress: subscribe('chatUploadProgress'),
      onStatus: subscribe('chatStatus'),
      onChanged: subscribe('chatChanged'),
      onReactEvent: subscribe('chatReactEvent'),
    }),
  };

  const emit = <K extends keyof Listeners>(kind: K, event: Parameters<Listener<K>>[0]) => {
    for (const listener of [...listeners[kind]]) (listener as (e: typeof event) => void)(event);
  };

  // vitest's mockReset restores the implementation given to vi.fn, so this returns every method to its default.
  const reset = () => {
    for (const group of Object.values(api)) for (const method of Object.values(group)) method.mockReset();
    for (const set of Object.values(listeners)) set.clear();
  };

  return { api, emit, reset, listenerCount: (kind: keyof Listeners) => listeners[kind].size };
}

export const fakeDesktop = createFake();

// The page entry reads window.desktop once and tests build their access from fakeDesktop.api directly; this keeps window.desktop set for the few that read it. The object stays the same for the whole file; call
// fakeDesktop.reset() in beforeEach.
Object.defineProperty(window, 'desktop', { value: fakeDesktop.api, configurable: true });

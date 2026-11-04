import { vi, type Mock } from 'vitest';
import type { DesktopApi, Unsubscribe } from '../../src/shared/desktop-api';
import type { IpcResult } from '../../src/shared/ipc/errors';

type Fn = (...args: never[]) => unknown;
export type MockedApi<T> = { [K in keyof T]: T[K] extends Fn ? Mock<T[K]> : MockedApi<T[K]> };

type Listeners = {
  deepLink: DesktopApi['app']['onDeepLink'];
  menuCommand: DesktopApi['app']['onMenuCommand'];
  indexProgress: DesktopApi['index']['onProgress'];
  settingsChanged: DesktopApi['settings']['onChanged'];
  chatUploadProgress: DesktopApi['chat']['onUploadProgress'];
  chatStatus: DesktopApi['chat']['onStatus'];
  chatChanged: DesktopApi['chat']['onChanged'];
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
    deepLink: new Set(),
    menuCommand: new Set(),
    indexProgress: new Set(),
    settingsChanged: new Set(),
    chatUploadProgress: new Set(),
    chatStatus: new Set(),
    chatChanged: new Set(),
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
      takeDeepLink: unavailable,
      onDeepLink: subscribe('deepLink'),
      onMenuCommand: subscribe('menuCommand'),
    }),
    workspace: stub<DesktopApi['workspace']>({
      choose: unavailable,
      list: unavailable,
      open: unavailable,
      forget: unavailable,
    }),
    files: stub<DesktopApi['files']>({
      list: () => Promise.resolve(ok({ files: [], truncated: false })),
      read: unavailable,
      write: unavailable,
    }),
    index: stub<DesktopApi['index']>({
      start: unavailable,
      cancel: unavailable,
      status: () => Promise.resolve(ok({ state: 'idle' })),
      onProgress: subscribe('indexProgress'),
    }),
    perf: stub<DesktopApi['perf']>({ rendererReady: unavailable }),
    search: stub<DesktopApi['search']>({ query: () => Promise.resolve(ok({ results: [], total: 0, tookMs: 0 })) }),
    settings: stub<DesktopApi['settings']>({
      get: unavailable,
      update: unavailable,
      onChanged: subscribe('settingsChanged'),
    }),
    chat: stub<DesktopApi['chat']>({
      status: unavailable,
      configure: unavailable,
      conversations: unavailable,
      messages: unavailable,
      loadDraft: unavailable,
      saveDraft: unavailable,
      search: unavailable,
      importLegacyDrafts: unavailable,
      finishLegacyDraftImport: unavailable,
      legacyDraftState: unavailable,
      legacyDraftStatus: unavailable,

      send: unavailable,
      markRead: unavailable,
      attach: unavailable,
      saveAttachment: unavailable,
      discard: unavailable,
      retry: unavailable,
      resetData: unavailable,
      onUploadProgress: subscribe('chatUploadProgress'),
      onStatus: subscribe('chatStatus'),
      onChanged: subscribe('chatChanged'),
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

// The renderer's lib/desktop.ts reads window.desktop once at import time, so a test must import this
// module before the component under test. The object stays the same for the whole file; call
// fakeDesktop.reset() in beforeEach.
Object.defineProperty(window, 'desktop', { value: fakeDesktop.api, configurable: true });

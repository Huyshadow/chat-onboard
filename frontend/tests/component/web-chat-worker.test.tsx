import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerGate } from '../../src/renderer/web/tab/WorkerGate';
import type { WorkerChatApi } from '../../src/renderer/features/chat/ports/web-chat-api';
import { SIGNED_OUT } from '../../src/shared/web-chat';
import type { FromWorker } from '../../src/shared/web-worker-protocol';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Status = Extract<FromWorker, { type: 'status' }>;

function fakeApi() {
  const listeners = new Set<(s: Status) => void>();
  const useHere = vi.fn();
  const api: WorkerChatApi = {
    snapshot: async () => SIGNED_OUT,
    action: async () => SIGNED_OUT,
    loaded: () => [],
    wantReactPart: () => undefined,
    prefetchReactParts: () => undefined,
    onReactsChanged: () => () => undefined,
    useHere,
    titleCache: () => ({ save: () => undefined, load: () => [] }),
    onStatus: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    onProgress: () => () => undefined,
    onReact: () => () => undefined,
    reattach: () => undefined,
    // The Worker's engine is ready at once (v1/2): the page's id clock is armed.
    onEngine: (cb) => { cb({ type: 'ready', last: 0, serverOffset: 0, unsent: [] }); return () => undefined; },
  };
  const emit = (status: Omit<Status, 'type'>) => act(() => { for (const cb of listeners) cb({ type: 'status', ...status }); });
  return { api, emit, useHere, listeners };
}

describe('worker gate', () => {
  it('shows the chat until the worker says otherwise', () => {
    const { api, emit } = fakeApi();
    render(<WorkerGate api={api}><p>chat ui</p></WorkerGate>);
    expect(screen.getByText('chat ui')).toBeTruthy();
    emit({ state: 'online' });
    expect(screen.getByText('chat ui')).toBeTruthy();
  });

  it('offers to take the chat over when another tab holds it', () => {
    const { api, emit, useHere } = fakeApi();
    render(<WorkerGate api={api}><p>chat ui</p></WorkerGate>);
    emit({ state: 'elsewhere' });
    expect(screen.getByText('Chat is open in another tab')).toBeTruthy();
    expect(screen.queryByText('chat ui')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use here' }));
    expect(useHere).toHaveBeenCalledTimes(1);
    emit({ state: 'connecting' });
    expect(screen.getByText('chat ui')).toBeTruthy();
  });

  it('shows a worker error with a Reload button', () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const { api, emit } = fakeApi();
    render(<WorkerGate api={api}><p>chat ui</p></WorkerGate>);
    emit({ state: 'error', message: 'Could not read the bridge config.' });
    expect(screen.getByRole('alert').textContent).toContain('Could not read the bridge config.');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('falls back to a generic message when the error has none', () => {
    const { api, emit } = fakeApi();
    render(<WorkerGate api={api}><p>chat ui</p></WorkerGate>);
    emit({ state: 'error' });
    expect(screen.getByRole('alert').textContent).toMatch(/chat/i);
  });

  it('stops listening when it unmounts', () => {
    const { api, listeners } = fakeApi();
    const { unmount } = render(<WorkerGate api={api}><p>chat ui</p></WorkerGate>);
    expect(listeners.size).toBe(1);
    unmount();
    expect(listeners.size).toBe(0);
  });
});

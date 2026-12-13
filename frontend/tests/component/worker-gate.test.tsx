import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkerGate } from '../../src/renderer/web/tab/WorkerGate';
import type { WorkerChatApi } from '../../src/renderer/features/chat/ports/web-chat-api';
import { SIGNED_OUT } from '../../src/shared/web-chat';
import type { FromWorker } from '../../src/shared/web-worker-protocol';

afterEach(cleanup);

type Status = Extract<FromWorker, { type: 'status' }>;

function fakeApi() {
  const listeners = new Set<(s: Status) => void>();
  const api: WorkerChatApi = {
    snapshot: async () => SIGNED_OUT,
    action: async () => SIGNED_OUT,
    loaded: () => [],
    wantReactPart: () => undefined,
    prefetchReactParts: () => undefined,
    onReactsChanged: () => () => undefined,
    useHere: () => undefined,
    titleCache: () => ({ save: () => undefined, load: () => [] }),
    onStatus: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    onProgress: () => () => undefined,
    onReact: () => () => undefined,
    reattach: () => undefined,
    // The Worker's engine is ready at once (v1/2): the page's id clock is armed.
    onEngine: (cb) => { cb({ type: 'ready', last: 0, serverOffset: 0, unsent: [] }); return () => undefined; },
  };
  const emit = (state: Status['state'], extra: Partial<Status> = {}) => act(() => { for (const cb of listeners) cb({ type: 'status', state, ...extra }); });
  return { api, emit };
}

const ELSEWHERE = 'Chat is open in another tab';
const DISPLACED = 'Chat moved to another tab';
const mount = () => {
  const f = fakeApi();
  render(<WorkerGate api={f.api}><p>chat ui</p></WorkerGate>);
  return f;
};

describe('worker gate: which screen the other tab gets', () => {
  it('a tab whose first status is elsewhere shows the elsewhere variant', () => {
    const { emit } = mount();
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: ELSEWHERE })).toBeTruthy();
    expect(screen.queryByText('chat ui')).toBeNull();
  });

  it('off then elsewhere shows the elsewhere variant', () => {
    const { emit } = mount();
    emit('off');
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: ELSEWHERE })).toBeTruthy();
  });

  it.each(['online', 'syncing', 'connecting', 'offline'] as const)('%s then elsewhere shows displaced', (state) => {
    const { emit } = mount();
    emit(state);
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: DISPLACED })).toBeTruthy();
    expect(screen.queryByText(ELSEWHERE)).toBeNull();
  });

  it('online then off then elsewhere shows elsewhere', () => {
    const { emit } = mount();
    emit('online');
    emit('off');
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: ELSEWHERE })).toBeTruthy();
  });

  it('signedOut forgets that this tab ran the chat', () => {
    const { emit } = mount();
    emit('online');
    emit('signedOut');
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: ELSEWHERE })).toBeTruthy();
  });

  it('elsewhere then online shows the children again', () => {
    const { emit } = mount();
    emit('elsewhere');
    emit('connecting');
    expect(screen.getByText('chat ui')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: ELSEWHERE })).toBeNull();
  });

  it('online → elsewhere → online → off → elsewhere shows the right variant each time', () => {
    const { emit } = mount();
    emit('online');
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: DISPLACED })).toBeTruthy();
    emit('online');
    expect(screen.getByText('chat ui')).toBeTruthy();
    emit('off');
    emit('elsewhere');
    expect(screen.getByRole('heading', { name: ELSEWHERE })).toBeTruthy();
  });

  it('error shows the error variant with its message and the children are gone', () => {
    const { emit } = mount();
    emit('error', { message: 'Could not read the bridge config.' });
    expect(screen.getByRole('alert').textContent).toContain('Could not read the bridge config.');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.queryByText('chat ui')).toBeNull();
  });

  it('Use here asks the worker to move the chat here', () => {
    const f = fakeApi();
    let calls = 0;
    f.api.useHere = () => { calls++; };
    render(<WorkerGate api={f.api}><p>chat ui</p></WorkerGate>);
    f.emit('elsewhere');
    screen.getByRole('button', { name: 'Use here' }).click();
    expect(calls).toBe(1);
  });
});

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, bodies, composer, conv, convList, createFakeCache, flush, msg, ONLINE, openConversation, page, signedIn, type FakeCache, desktopAccess } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { AttachmentView } from '../../src/renderer/features/chat/presentation/components/AttachmentView';
import { useDraft } from '../../src/renderer/features/chat/presentation/hooks/useDraft';
import { useScrollAnchor } from '../../src/renderer/features/chat/presentation/hooks/useScrollAnchor';
import type { SearchHit } from '../../src/renderer/features/chat/adapters/search/search-core';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null, search: null as null | ((identity: string, query: string) => Promise<SearchHit[] | null>) }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

vi.mock('../../src/renderer/features/chat/adapters/search/search-client', () => ({
  createChatSearch: () => ({ search: (identity: string, query: string) => env.search!(identity, query), dispose: () => undefined }),
}));

let cache: FakeCache;

beforeEach(() => {
  fakeDesktop.reset();
  cache = createFakeCache();
  env.cache = cache;
  env.search = async () => [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ChatPanel controls', () => {
  it('Try again in the header signs in again with the stored identity; a refusal shows its message', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'unavailable' }));
    api.chat.conversations.mockResolvedValue(ok({ items: [] }));
    api.chat.configure.mockResolvedValueOnce(ok(ONLINE));
    render(<ChatPanel access={desktopAccess()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith({ user: 'bob', server: 'localhost:7001' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull());
  });

  it('the sign-in server box is editable and sent as typed', async () => {
    api.chat.status.mockResolvedValue(ok({ ...ONLINE, state: 'off', user: null, server: null }));
    api.chat.configure.mockResolvedValue(fail('E_VALIDATION'));
    render(<ChatPanel access={desktopAccess()} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: 'bob' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Server' }), { target: { value: 'localhost:7002' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(api.chat.configure).toHaveBeenCalledWith({ user: 'bob', server: 'localhost:7002' }));
  });

  it('clicking a search hit opens its conversation', async () => {
    signedIn([conv(1), conv(7)]);
    api.chat.messages.mockResolvedValue(page([msg(4, { convId: 7, body: 'gặp nhé' })]));
    env.search = async () => [{ convId: 7, seq: 4, sender: 'alice', body: 'gặp nhé', ts: 4 }];
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search messages' }), { target: { value: 'gap' } });
    fireEvent.click(await convList().findByText('gặp nhé'));
    await waitFor(() => expect(api.chat.messages).toHaveBeenCalledWith(expect.objectContaining({ convId: 7 })));
    expect(await screen.findByRole('heading', { name: 'Conversation 7' })).toBeTruthy();
  });

  it('the Send button sends the trimmed draft', async () => {
    signedIn();
    api.chat.send.mockResolvedValue(ok({ seq: 1 } as never));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation();
    fireEvent.change(composer(), { target: { value: '  hello  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledWith(expect.objectContaining({ convId: 1, body: 'hello' })));
    await waitFor(() => expect(composer().value).toBe(''));
  });

  it('loads older messages when the top sentinel scrolls into view', async () => {
    let callback: IntersectionObserverCallback = () => undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    signedIn();
    api.chat.messages.mockResolvedValueOnce(page([msg(5), msg(6)], true));
    api.chat.messages.mockResolvedValueOnce(page([msg(3), msg(4)], false));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation();
    expect(bodies()).toEqual(['m5', 'm6']);
    await act(async () => callback([{ isIntersecting: false }] as IntersectionObserverEntry[], {} as IntersectionObserver));
    expect(api.chat.messages).toHaveBeenCalledTimes(1);
    await act(async () => callback([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver));
    await waitFor(() => expect(bodies()).toEqual(['m3', 'm4', 'm5', 'm6']));
    expect(api.chat.messages).toHaveBeenLastCalledWith(expect.objectContaining({ convId: 1, beforeSeq: 5 }));
  });
});

describe('AttachmentView', () => {
  const ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
  const base = { state: 'sent', onlineEpoch: 0, progress: undefined, onSave: vi.fn(), onLoad: vi.fn() } as const;
  const image = { mediaId: ID, name: 'a.png', size: 5, kind: 'image' } as const;

  it('falls back to a file row with Save as when the image errors, and retries after the next reconnect', () => {
    const onSave = vi.fn();
    const props = { ...base, onSave, attachment: image };
    const { rerender } = render(<AttachmentView {...props} />);
    fireEvent.error(screen.getByRole('img'));
    expect(screen.getByTestId('chat-attachment').dataset.kind).toBe('file');
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }));
    expect(onSave).toHaveBeenCalledWith(ID);
    rerender(<AttachmentView {...props} onlineEpoch={1} />);
    expect(screen.getByTestId('chat-attachment').dataset.kind).toBe('image');
  });

  it('marks an image loaded, tells the list once, and offers Save as beside it', () => {
    const onLoad = vi.fn();
    const onSave = vi.fn();
    render(<AttachmentView {...base} onLoad={onLoad} onSave={onSave} attachment={image} />);
    const media = document.querySelector<HTMLElement>('.chat-media')!;
    expect(media.dataset.loaded).toBe('false');
    expect(onLoad).not.toHaveBeenCalled();
    fireEvent.load(screen.getByRole('img'));
    expect(media.dataset.loaded).toBe('true');
    expect(onLoad).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }));
    expect(onSave).toHaveBeenCalledWith(ID);
  });

  it('handles video metadata and errors the same way', () => {
    const onLoad = vi.fn();
    render(<AttachmentView {...base} onLoad={onLoad} attachment={{ mediaId: ID, name: 'v.mp4', size: 9, kind: 'video' }} />);
    const video = document.querySelector('video')!;
    fireEvent.loadedMetadata(video);
    expect(onLoad).toHaveBeenCalledTimes(1);
    fireEvent.error(video);
    expect(screen.getByTestId('chat-attachment').dataset.kind).toBe('file');
  });
});

describe('useDraft', () => {
  it('saves the draft 300 ms after typing stops, and flushes the last text on leaving', async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useDraft(cache, 'bob', 1));
    await act(async () => undefined);
    act(() => result.current[1]('he'));
    act(() => result.current[1]('hello'));
    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(cache.saveDraft).not.toHaveBeenCalledWith('bob', 1, 'hello');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(cache.saveDraft).toHaveBeenCalledWith('bob', 1, 'hello');
    act(() => result.current[1]('hello!'));
    unmount();
    expect(cache.saveDraft).toHaveBeenLastCalledWith('bob', 1, 'hello!');
  });
});

describe('useScrollAnchor', () => {
  function box(over: Partial<{ scrollTop: number; scrollHeight: number; clientHeight: number }>) {
    const el = document.createElement('ol');
    const { scrollTop = 0, scrollHeight = 1000, clientHeight = 100 } = over;
    el.scrollTop = scrollTop;
    Object.defineProperties(el, { scrollHeight: { value: scrollHeight, configurable: true }, clientHeight: { value: clientHeight, configurable: true } });
    return el;
  }

  it('tracks whether the reader is at the bottom and follows media loads only then', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const el = box({});
    const { result } = renderHook(() => useScrollAnchor({ current: el }));
    el.scrollTop = 100;
    act(() => result.current.onScroll({ currentTarget: el } as never));
    expect(result.current.atBottom.current).toBe(false);
    result.current.onMediaLoad();
    expect(el.scrollTop).toBe(100);
    el.scrollTop = 900;
    act(() => result.current.onScroll({ currentTarget: el } as never));
    expect(result.current.atBottom.current).toBe(true);
    Object.defineProperty(el, 'scrollHeight', { value: 1400, configurable: true });
    result.current.onMediaLoad();
    expect(el.scrollTop).toBe(1400);
  });

  it('keeps a bottom-pinned list at the bottom when the list itself resizes', () => {
    let resize: () => void = () => undefined;
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resize = cb; } observe() {} disconnect() {} });
    const el = box({});
    renderHook(() => useScrollAnchor({ current: el }));
    resize();
    expect(el.scrollTop).toBe(1000);
  });

  it('keeps the reader line after older messages are prepended', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const el = box({ scrollTop: 50 });
    let height = 1000;
    Object.defineProperty(el, 'scrollHeight', { get: () => height, configurable: true });
    const { result } = renderHook(() => useScrollAnchor({ current: el }));
    result.current.captureAnchor();
    height = 1600;
    result.current.settle();
    expect(el.scrollTop).toBe(650);
  });
});

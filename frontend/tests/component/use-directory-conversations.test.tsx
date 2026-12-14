import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationTitle, DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';
import { useDirectoryConversations, type DirectoryConversationsInput } from '@renderer/features/chat/presentation/conversations/useDirectoryConversations';

afterEach(cleanup);

const direct = (convId: number, peer: string): ConversationTitle => ({ convId, kind: 'direct', title: peer, peer, memberCount: 2, members: [] });
const group = (convId: number): ConversationTitle => ({ convId, kind: 'group', title: `Group ${convId}`, peer: null, memberCount: 3, members: [] });
const listed = (items: ConversationTitle[]) => ({ ok: true as const, data: { items } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function setup(answers: Array<ReturnType<typeof listed> | Promise<ReturnType<typeof listed>>>, state: 'online' | 'off' = 'online') {
  const conversations = vi.fn();
  for (const answer of answers) conversations.mockImplementationOnce(async () => answer);
  conversations.mockImplementation(async () => answers[answers.length - 1]);
  const port = { conversations, searchUsers: vi.fn(), createConversation: vi.fn(), presence: vi.fn(async () => ({ ok: true as const, data: { online: [] } })) } as unknown as DirectoryPort;
  const setDirectoryIds = vi.fn<(ids: ReadonlySet<number>) => void>();
  const input = (callback: DirectoryConversationsInput['setDirectoryIds'] = setDirectoryIds): DirectoryConversationsInput => ({
    directory: port, user: 'alice', snapshot: { state, conversations: [] }, loaded: [], setDirectoryIds: callback,
  });
  const lastIds = () => setDirectoryIds.mock.calls.at(-1)?.[0];
  return { conversations, setDirectoryIds, input, lastIds };
}

describe('useDirectoryConversations', () => {
  it('publishes the listed ids', async () => {
    const { input, lastIds } = setup([listed([group(3), group(4)])]);
    renderHook(() => useDirectoryConversations(input()));
    await waitFor(() => expect(lastIds()).toEqual(new Set([3, 4])));
  });

  it("rows merge the directory's titles with what the page knows", async () => {
    const { input } = setup([listed([group(3)])], 'off');
    const { result } = renderHook(() => useDirectoryConversations(input()));
    expect(result.current.rows).toBeNull();
    await waitFor(() => expect(result.current.rows?.map((r) => [r.convId, r.title])).toEqual([[3, 'Group 3']]));
  });

  it("directChats maps each direct chat's peer to its conversation", async () => {
    const { input } = setup([listed([direct(3, 'bob'), group(4)])]);
    const { result } = renderHook(() => useDirectoryConversations(input()));
    await waitFor(() => expect(result.current.directChats).toEqual(new Map([['bob', 3]])));
  });

  it('noteCreated trusts a new chat at once and reloads', async () => {
    const reload = deferred<ReturnType<typeof listed>>();
    const { conversations, input, lastIds } = setup([listed([group(3)]), reload.promise]);
    const { result } = renderHook(() => useDirectoryConversations(input()));
    await waitFor(() => expect(lastIds()).toEqual(new Set([3])));
    act(() => result.current.noteCreated(9));
    expect(lastIds()).toEqual(new Set([3, 9]));
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(2));
    reload.resolve(listed([group(3), group(9)]));
  });

  it('a reload that lacks the new chat settles it', async () => {
    const reload = deferred<ReturnType<typeof listed>>();
    const { input, lastIds } = setup([listed([group(3)]), reload.promise]);
    const { result } = renderHook(() => useDirectoryConversations(input()));
    await waitFor(() => expect(lastIds()).toEqual(new Set([3])));
    act(() => result.current.noteCreated(9));
    reload.resolve(listed([group(3)]));
    await waitFor(() => expect(lastIds()).toEqual(new Set([3])));
  });

  it('a new setDirectoryIds callback does not settle a trusted chat early', async () => {
    const reload = deferred<ReturnType<typeof listed>>();
    const { input, lastIds, setDirectoryIds } = setup([listed([group(3)]), reload.promise]);
    const { result, rerender } = renderHook(({ callback }) => useDirectoryConversations(input(callback)), { initialProps: { callback: setDirectoryIds } });
    await waitFor(() => expect(lastIds()).toEqual(new Set([3])));
    act(() => result.current.noteCreated(9));
    const next = vi.fn<(ids: ReadonlySet<number>) => void>();
    rerender({ callback: next });
    expect(next).not.toHaveBeenCalled();
    reload.resolve(listed([group(3), group(9)]));
    await waitFor(() => expect(next).toHaveBeenLastCalledWith(new Set([3, 9])));
  });

  it('unmount clears the published ids', async () => {
    const { input, lastIds } = setup([listed([group(3)])]);
    const { unmount } = renderHook(() => useDirectoryConversations(input()));
    await waitFor(() => expect(lastIds()).toEqual(new Set([3])));
    unmount();
    expect(lastIds()).toEqual(new Set());
  });
});

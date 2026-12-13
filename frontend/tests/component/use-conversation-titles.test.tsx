import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationTitle, DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';
import { useConversationTitles } from '@renderer/features/chat/presentation/conversations/useConversationTitles';

afterEach(cleanup);

const direct = (convId: number, peer: string): ConversationTitle => ({
  convId, kind: 'direct', title: peer, peer, memberCount: 2, members: [{ userId: 'bob', name: 'bob' }, { userId: peer, name: peer }],
});
const listed = (items: ConversationTitle[]) => ({ ok: true as const, data: { items } });

function setup(answers: ReturnType<typeof listed>[]) {
  const conversations = vi.fn();
  for (const answer of answers) conversations.mockImplementationOnce(async () => answer);
  conversations.mockImplementation(async () => answers[answers.length - 1]);
  const directory = { conversations, searchUsers: vi.fn(), createConversation: vi.fn(), presence: vi.fn() } as unknown as DirectoryPort;
  return { conversations, directory };
}

describe('useConversationTitles', () => {
  it('a chat known from its messages but missing from the list (someone else started it) reloads the list once', async () => {
    const { conversations, directory } = setup([listed([direct(3, 'carol')]), listed([direct(3, 'carol'), direct(9, 'alice')])]);
    const { result, rerender } = renderHook(({ seen }) => useConversationTitles(directory, 'bob', true, seen), { initialProps: { seen: [3] as readonly number[] } });
    await waitFor(() => expect(result.current[0].map((t) => t.convId)).toEqual([3]));
    expect(conversations).toHaveBeenCalledTimes(1);
    // alice's first message arrives: the chat process now knows conversation 9.
    rerender({ seen: [9, 3] });
    await waitFor(() => expect(result.current[0].find((t) => t.convId === 9)).toMatchObject({ kind: 'direct', title: 'alice' }));
    expect(conversations).toHaveBeenCalledTimes(2);
  });

  it('a chat the list still lacks after its reload is not asked for again (no loop); another new chat is', async () => {
    const { conversations, directory } = setup([listed([direct(3, 'carol')])]);
    const { rerender } = renderHook(({ seen }) => useConversationTitles(directory, 'bob', true, seen), { initialProps: { seen: [3, 9] as readonly number[] } });
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(2));
    rerender({ seen: [3, 9] });
    rerender({ seen: [9, 3] });
    await new Promise((r) => setTimeout(r, 20));
    expect(conversations).toHaveBeenCalledTimes(2);
    rerender({ seen: [3, 9, 12] });
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(3));
  });

  it('chats the list already names reload nothing', async () => {
    const { conversations, directory } = setup([listed([direct(3, 'carol'), direct(9, 'alice')])]);
    const { result, rerender } = renderHook(({ seen }) => useConversationTitles(directory, 'bob', true, seen), { initialProps: { seen: [] as readonly number[] } });
    await waitFor(() => expect(result.current[0]).toHaveLength(2));
    rerender({ seen: [3, 9] });
    await new Promise((r) => setTimeout(r, 20));
    expect(conversations).toHaveBeenCalledTimes(1);
  });

  it('offline: an unknown chat waits; coming online reloads as before', async () => {
    const { conversations, directory } = setup([listed([direct(3, 'carol')]), listed([direct(3, 'carol'), direct(9, 'alice')])]);
    const { result, rerender } = renderHook(({ seen, online }) => useConversationTitles(directory, 'bob', online, seen), { initialProps: { seen: [3] as readonly number[], online: false } });
    await waitFor(() => expect(conversations).toHaveBeenCalledTimes(1));
    rerender({ seen: [3, 9], online: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(conversations).toHaveBeenCalledTimes(1);
    rerender({ seen: [3, 9], online: true });
    await waitFor(() => expect(result.current[0].map((t) => t.convId)).toEqual([3, 9]));
  });
});

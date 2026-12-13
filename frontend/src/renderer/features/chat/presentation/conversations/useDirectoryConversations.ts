import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatViewMessage, ChatViewSnapshot } from '@shared/domain/chat-view';
import type { ConversationTitle, DirectoryPort } from '@renderer/features/chat/application/directory/directory-port';
import { createKnownConversations } from '@renderer/features/chat/application/directory/known-conversations';
import { knownFromLoaded, mergeRows, type RailRow } from '@renderer/features/chat/presentation/conversations/rail-rows';
import { useConversationTitles } from './useConversationTitles';
import { usePresence } from './usePresence';

export interface DirectoryConversationsInput {
  directory: DirectoryPort;
  user: string;
  snapshot: Pick<ChatViewSnapshot, 'state' | 'conversations' | 'unread' | 'reactLast'>;
  loaded: readonly ChatViewMessage[];
  setDirectoryIds(ids: ReadonlySet<number>): void;
}

export interface DirectoryConversations {
  titles: ConversationTitle[];
  rows: RailRow[] | null;
  directChats: ReadonlyMap<string, number>; // peer account -> convId, direct chats only
  presence: ReadonlyMap<string, boolean>;
  noteCreated(convId: number): void; // trust it, publish ids, reload the list
}

/** The account directory's view of the page: the conversation list and who is online. It tells the page which
 * conversations are real, so a chat made here is kept before the directory's list says so. */
export function useDirectoryConversations({ directory, user, snapshot, loaded, setDirectoryIds }: DirectoryConversationsInput): DirectoryConversations {
  const online = snapshot.state === 'online';
  // A conversation the Worker knows from its messages and the list lacks (someone else started it) reloads the list.
  const [titles, reload] = useConversationTitles(directory, user, online, snapshot.conversations);
  const [known] = useState(createKnownConversations);
  // The latest callback, so a new one each render is not a new list: the effects below must run on the list only.
  const publish = useRef(setDirectoryIds);
  publish.current = setDirectoryIds;

  useEffect(() => {
    known.listed(titles.map((t) => t.convId));
    publish.current(known.ids());
  }, [titles, known]);
  useEffect(() => () => publish.current(new Set()), []);

  const knownRows = useMemo(
    () => (snapshot.state === 'online' || snapshot.conversations.length > 0 ? knownFromLoaded(snapshot.conversations, loaded, snapshot.unread, snapshot.reactLast) : null),
    [snapshot.state, snapshot.conversations, snapshot.unread, snapshot.reactLast, loaded],
  );
  const rows = useMemo(() => mergeRows(knownRows, titles), [knownRows, titles]);
  const directChats = useMemo(() => new Map(titles.flatMap((t) => (t.kind === 'direct' && t.peer ? [[t.peer, t.convId] as const] : []))), [titles]);
  // One poll for the list and the open thread: the people of the direct chats.
  const peers = useMemo(() => [...new Set(directChats.keys())], [directChats]);
  const presence = usePresence(directory, user, peers, online);

  const noteCreated = useCallback((convId: number) => {
    known.trust(convId);
    publish.current(known.ids());
    reload();
  }, [known, reload]);

  return { titles, rows, directChats, presence, noteCreated };
}

export interface KnownConversations {
  /** A chat made here: real before the directory's list says so. */
  trust(convId: number): void;
  /** A directory list arrived: it settles every chat trusted before it. */
  listed(listIds: readonly number[]): void;
  /** What the page treats as real now: the last list plus chats still trusted. */
  ids(): ReadonlySet<number>;
}

export function createKnownConversations(): KnownConversations {
  let list = new Set<number>();
  const created = new Set<number>();
  let awaiting = false;
  return {
    trust(convId) {
      created.add(convId);
      awaiting = true;
    },
    listed(listIds) {
      if (awaiting) {
        awaiting = false;
        created.clear();
      }
      list = new Set(listIds);
    },
    ids: () => new Set([...list, ...created]),
  };
}

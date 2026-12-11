import { createContext, useContext, useMemo } from 'react';

/** The open chat's members, account to display name (from the chat list's `members`, kept offline). Without a provider
 * the reactions dialog shows account names. */
export const MemberNamesContext = createContext<ReadonlyMap<string, string>>(new Map());

export const useMemberNames = (): ReadonlyMap<string, string> => useContext(MemberNamesContext);

/** The map a thread provides, the same one until the members change. */
export function useNamesOf(members: readonly { userId: string; name: string }[] | undefined): ReadonlyMap<string, string> {
  return useMemo(() => new Map((members ?? []).map((m) => [m.userId, m.name])), [members]);
}

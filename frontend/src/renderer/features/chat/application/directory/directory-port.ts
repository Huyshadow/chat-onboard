import type { AccessResult } from '../access/chat-access';

export interface Person {
  id: string;
  displayName: string;
}

/** What a conversation is called, from the directory. The same shape as the IPC `ConversationTitle`: the desktop adapter
 * assigns one to the other, so a drift between them fails to compile there. */
export interface ConversationTitle {
  convId: number;
  kind: 'direct' | 'group';
  title: string | null;
  peer: string | null;
  memberCount: number;
  /** Everyone who has been in it, those who left too: the reactions dialog shows their names. */
  members: { userId: string; name: string }[];
}

export interface NewConversationRequest {
  kind: 'direct' | 'group';
  title?: string;
  members: string[];
}

/** The account service's directory as the chat UI needs it: titles, people and new conversations. The desktop reaches it
 * over IPC and the browser through the bridge's same-origin routes. Errors keep the desktop IPC codes, so the dialog's
 * copy is the same on both. */
export interface DirectoryPort {
  conversations(): Promise<AccessResult<{ items: ConversationTitle[] }>>;
  searchUsers(req: { query: string }): Promise<AccessResult<{ users: Person[]; total: number }>>;
  createConversation(req: NewConversationRequest): Promise<AccessResult<{ convId: number; kind: 'direct' | 'group'; title: string | null; created: boolean }>>;
  /** Which of these accounts are online; the account service only answers for people who share a conversation with the caller. */
  presence(req: { users: string[] }): Promise<AccessResult<{ online: string[] }>>;
}

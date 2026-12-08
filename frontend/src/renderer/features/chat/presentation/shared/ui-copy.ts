import type { ChatStatus, ResetChatDataError } from '@renderer/features/chat/ports/desktop-chat';
import { messagesFrom, type ErrorMessages } from '@renderer/lib/errors';

const MESSAGES = {
  E_CHAT_NOT_CONFIGURED: 'Sign in to chat first.',
  E_CHAT_UNAVAILABLE: 'Chat is not responding. It restarts on its own; try again in a moment.',
  E_NOT_SAVED: 'Signed in for this session, but the setting could not be saved.',
  E_VALIDATION: 'Enter an account name and password.',
  E_ATTACHMENT_TOO_LARGE: 'Files up to 200 MB can be sent.',
  E_ATTACHMENT_UNREADABLE: 'That file could not be read. Pick it again.',
  E_MEDIA_UNAVAILABLE: 'This chat server does not share files right now.',
  E_ATTACHMENT_NOT_SAVED: 'The file could not be saved for sending. Free some browser storage and try again.',
  E_NOT_FOUND: 'That file is not available.',
  E_BUSY: 'A file dialog is already open.',
  // R5: 50 of this chat's messages are still unsent; the text stays in the box.
  E_SEND_TOO_FAST: 'You are sending too fast. Wait for your messages to go out, then send again.',
} satisfies ErrorMessages;

export const chatMessageFor = messagesFrom(MESSAGES);

const NEW_CONVERSATION_MESSAGES = {
  E_CHAT_NOT_CONFIGURED: 'Sign in to chat first.',
  E_CHAT_UNAVAILABLE: 'The directory is not responding. Try again in a moment.',
  E_NOT_FOUND: 'That person is not available.',
  E_VALIDATION: 'Check the group name and the people you picked.',
} satisfies ErrorMessages;

/** What "New chat" says about a failed search or create; the generic copy above talks about files. */
export const newConversationMessageFor = messagesFrom(NEW_CONVERSATION_MESSAGES);

const STATE_COPY = {
  keystore_unavailable: 'Chat needs the system keychain to protect its data, and it is not available on this computer.',
  key_lost:
    'The key that protects your chat data could not be read. Relaunch DeskFlow and try again first; a denied keychain prompt looks like this. If it stays missing, reset chat data to start again; unsent messages are lost.',
  db_newer: 'This chat data was written by a newer DeskFlow. Update DeskFlow to open it.',
  db_failed: 'The chat database could not be opened. Try again; if it keeps failing, reset chat data to start again. Unsent messages are lost.',
} as const satisfies Partial<Record<ChatStatus['state'], string>>;

export type BlockedState = keyof typeof STATE_COPY;
export const BLOCKED_STATES = Object.keys(STATE_COPY) as BlockedState[];

export function chatStateCopy(state: BlockedState): string {
  return STATE_COPY[state];
}

export type ErrorTone = 'info' | 'warning' | 'danger';
export type ErrorIcon = 'lock' | 'key' | 'update' | 'database';

/** The heading, tint and icon of each blocked state on the error screen; the sentence under the heading is STATE_COPY. */
const STATE_SCREEN = {
  keystore_unavailable: { title: 'Keychain not available', tone: 'warning', icon: 'lock' },
  key_lost: { title: 'Chat data is locked', tone: 'danger', icon: 'key' },
  db_newer: { title: 'Update DeskFlow', tone: 'info', icon: 'update' },
  db_failed: { title: 'Chat data could not be opened', tone: 'danger', icon: 'database' },
} as const satisfies Record<BlockedState, { title: string; tone: ErrorTone; icon: ErrorIcon }>;

export function chatStateScreen(state: BlockedState): { title: string; tone: ErrorTone; icon: ErrorIcon } {
  return STATE_SCREEN[state];
}

export const RESET_CONFIRM = 'Delete local chat data?';

const RESET_FAILED = 'Chat data could not be reset. Try again.';

const RESET_MESSAGES = {
  E_CHAT_NOT_CONFIGURED: RESET_FAILED,
  E_NOT_SAVED: RESET_FAILED,
} satisfies Record<ResetChatDataError, string>;

export function resetMessageFor(code: string): string {
  return RESET_MESSAGES[code as keyof typeof RESET_MESSAGES] ?? RESET_FAILED;
}

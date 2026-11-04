import type { chatResetData, ChatStatus } from '../../../../shared/ipc/channels/chat';
import { messagesFrom, type ErrorMessages } from '../../../lib/errors';

const MESSAGES = {
  E_CHAT_NOT_CONFIGURED: 'Sign in to chat first.',
  E_CHAT_UNAVAILABLE: 'Chat is not responding. It restarts on its own; try again in a moment.',
  E_NOT_SAVED: 'Signed in for this session, but the setting could not be saved.',
  E_VALIDATION: 'Use a lowercase name and a localhost server, like localhost:7001.',
  E_ATTACHMENT_TOO_LARGE: 'Files up to 200 MB can be sent.',
  E_ATTACHMENT_UNREADABLE: 'That file could not be read. Pick it again.',
  E_MEDIA_UNAVAILABLE: 'This chat server does not share files right now.',
  E_NOT_FOUND: 'That file is not available.',
  E_BUSY: 'A file dialog is already open.',
} satisfies ErrorMessages;

export const chatMessageFor = messagesFrom(MESSAGES);

const MIGRATION_FAILED = 'Your older chat history could not be moved. Try again — signing out leaves it behind.';

const STATE_COPY = {
  keystore_unavailable: 'Chat needs the system keychain to protect its data, and it is not available on this computer.',
  key_lost:
    'The key that protects your chat data could not be read. Relaunch DeskFlow and try again first; a denied keychain prompt looks like this. If it stays missing, reset chat data to start again; unsent messages are lost.',
  db_newer: 'This chat data was written by a newer DeskFlow. Update DeskFlow to open it.',
  db_failed: 'The chat database could not be opened. Try again; if it keeps failing, reset chat data to start again. Unsent messages are lost.',
  migration_failed: MIGRATION_FAILED,
} as const satisfies Partial<Record<ChatStatus['state'], string>>;

export type BlockedState = keyof typeof STATE_COPY;
export const BLOCKED_STATES = Object.keys(STATE_COPY) as BlockedState[];

export function chatStateCopy(state: BlockedState): string {
  return STATE_COPY[state];
}

export const MIGRATING = 'Moving your chat history into the encrypted store… {done} of {total}';

export const MIGRATING_LEAD = MIGRATING.slice(0, MIGRATING.indexOf('…') + 1);

export function migratingCount(progress: ChatStatus['migration']): string | null {
  if (!progress || progress.total === 0) return null;
  return `${progress.done} of ${progress.total}`;
}

export function migratingCopy(progress: ChatStatus['migration']): string {
  if (!progress || progress.total === 0) return MIGRATING.slice(0, MIGRATING.indexOf('…') + 1);
  return MIGRATING.replace('{done}', String(progress.done)).replace('{total}', String(progress.total));
}

export const RESET_CONFIRM = 'Delete local chat data?';

const RESET_FAILED = 'Chat data could not be reset. Try again.';

const RESET_MESSAGES = {
  E_CHAT_NOT_CONFIGURED: RESET_FAILED,
  E_NOT_SAVED: RESET_FAILED,
} satisfies Record<(typeof chatResetData)['errors'][number], string>;

export function resetMessageFor(code: string): string {
  return RESET_MESSAGES[code as keyof typeof RESET_MESSAGES] ?? RESET_FAILED;
}

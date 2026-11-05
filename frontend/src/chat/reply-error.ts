export type ReplyCode = 'E_CHAT_UNAVAILABLE' | 'E_MEDIA_UNAVAILABLE' | 'E_ATTACHMENT_UNREADABLE';

/** A refusal the chat process answers main with, by code; anything else thrown is E_INTERNAL. */
export class ReplyError extends Error {
  constructor(readonly code: ReplyCode) {
    super(code);
  }
}

// The receiver state machine on the message author's devices (spec 6.6, C0–C6; G13) is pure and lives with the plain
// shared chat values, because the stores (both of them) diff in the transaction that saves the set. Re-exported here.
export { applyReactRead, diffReactions } from '@shared/domain/chat-domain';
export type { MsgReactState, ReactRow, ReceiverEffect } from '@shared/domain/chat-domain';

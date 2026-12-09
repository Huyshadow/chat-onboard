import type { LogRow, ReactAck } from '@shared/domain/chat-domain';
import { foldLogRows, type MsgReactRows } from '@shared/domain/react-state';

// The fold itself lives in the plain domain (react-state) because the SQLite store, which may not import the chat application, runs it
// too; it is named here as the receiver's rule: the counts of a message are the sum of its log rows, applied in seq order.
export { foldLogRows };
export type { LogRow, MsgReactRows };

/**
 * An OK ACK's seq per op (`client_react_id` → the log seq of its row). It is read only: an ACK never writes the store and never
 * moves `reaction_rev` or `react_last_seq`, because the rows below that seq may not have been pulled yet. Only a log pull moves them;
 * the sender lane keeps its overlay op until the store's `react_last_seq` (the message's `reaction_rev`) reaches the op's seq.
 */
export function ackSeqs(ack: Extract<ReactAck, { status: 'OK' }>): Map<string, number> {
  return new Map(ack.seqs.map((s) => [s.clientReactId, s.seq]));
}

import type { ReactAddOp, ReactClearOp } from './contract';

/** A REACT_ADD as a test writes it: `delta` taps of `reactId` on message `seq` of c1. */
export function addOp(opId: string, reactId: string, delta = 1, seq = 1, convId = 'c1'): ReactAddOp {
  return { schema_version: 1, type: 'REACT_ADD', op_id: opId, conversation_id: convId, message_seq: String(seq), react_id: reactId, delta: String(delta) };
}

export function clearOp(opId: string, seq = 1, convId = 'c1'): ReactClearOp {
  return { schema_version: 1, type: 'REACT_CLEAR', op_id: opId, conversation_id: convId, message_seq: String(seq) };
}

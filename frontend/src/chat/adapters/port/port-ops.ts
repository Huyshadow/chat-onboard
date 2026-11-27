import type { PortChannel } from '@shared/ipc/chat-port';
import type { RequestOut } from '@shared/ipc/contract';
import type { ChatOp } from './port-protocol';

type OpTable = { [C in PortChannel as C['name']]: (req: RequestOut<C>) => ChatOp };

/** The commands reach the chat process over the brokered port: the request → op mapping, kept apart from the runtime. */
export const PORT_OPS: OpTable = {
  'chat:send': (req) => ({ op: 'send', convId: req.convId, body: req.body, clientMsgId: req.clientMsgId, ts: req.ts, ...(req.held && { held: true }) }),
  'chat:markRead': (req) => ({ op: 'markRead', convId: req.convId }),
  'chat:receipts': (req) => ({ op: 'receipts', convId: req.convId }),
  'chat:history': (req) => ({ op: 'history', convId: req.convId, older: req.older, ...(req.beforeSeq !== undefined && { beforeSeq: req.beforeSeq }) }),
  'chat:react': (req) => ({ op: 'react', convId: req.convId, seq: req.seq, reactId: req.reactId, ...(req.effect && { effect: req.effect }) }),
  'chat:clearReacts': (req) => ({ op: 'clearReacts', convId: req.convId, seq: req.seq }),
  'chat:markReactionPlayed': (req) => ({ op: 'markReactionPlayed', convId: req.convId, seq: req.seq, rev: req.rev }),
  'chat:discard': (req) => ({ op: 'discard', clientMsgId: req.clientMsgId }),
  'chat:retry': (req) => ({ op: 'retry', clientMsgId: req.clientMsgId }),
};

export function opFor<C extends PortChannel>(channel: C, req: RequestOut<C>): ChatOp {
  return (PORT_OPS[channel.name] as (req: RequestOut<C>) => ChatOp)(req);
}

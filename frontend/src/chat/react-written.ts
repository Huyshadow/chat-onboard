import type { ReactEvent } from '../shared/domain/chat-domain';

/**
 * Messages to re-read when reaction state is durable: the ones a log pull moved. An ACK writes nothing (it only names seqs), so it
 * names no message to re-read.
 */
export function writtenReacts(event: ReactEvent): { conv: number; serverId: number }[] {
  if (event.type === 'reactsApplied') return event.applied.map((a) => ({ conv: a.conv, serverId: a.serverId }));
  return [];
}

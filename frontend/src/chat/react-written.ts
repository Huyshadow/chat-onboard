import type { ReactEvent } from '../shared/domain/chat-domain';

/**
 * Messages to re-read when reaction state is durable. An ACK also names messages whose revision another transaction wrote first.
 */
export function writtenReacts(event: ReactEvent): { conv: number; serverId: number }[] {
  if (event.type === 'reactsApplied') return event.applied.map((a) => ({ conv: a.conv, serverId: a.serverId }));
  if (event.type === 'ack' && event.ack.status === 'OK') {
    return event.ack.msgs.map((m) => ({ conv: event.ack.conv, serverId: m.msg }));
  }
  return [];
}

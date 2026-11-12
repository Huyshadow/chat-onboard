import {
  EVENT_PAYLOAD_VERSION,
  type LocalMessage,
  type LocalReaction,
  type SyncEvent,
  ackedLocalId,
} from '@shared/domain/chat-events';

export interface ConvProjection {
  convId: number;
  lastEventSeq: number;
  lastMsgSeq: number;
  messages: Map<string, LocalMessage>;
  reactions: Map<string, LocalReaction>;
  readState: Map<string, number>;
}

export const reactionKey = (r: Pick<LocalReaction, 'convId' | 'messageSeq' | 'userId' | 'reactKey'>): string =>
  `${r.convId}:${r.messageSeq}:${r.userId}:${r.reactKey}`;

export type ProjectionStop =
  | { reason: 'gap'; expected: number; got: number }
  | { reason: 'unsupported'; eventSeq: number; type: string; payloadVersion: number }
  | { reason: 'wrong_conv'; eventSeq: number; convId: number };

const KNOWN_TYPES: ReadonlySet<string> = new Set(['message_created', 'reaction_set', 'reaction_unset', 'read_updated']);

type MessageCreated = Extract<SyncEvent, { type: 'message_created' }>;

function applyMessageCreated(messages: Map<string, LocalMessage>, convId: number, event: MessageCreated): void {
  const p = event.payload;
  for (const row of messages.values()) {
    if (row.serverMsgId === p.serverMsgId || (row.messageSeq === p.messageSeq && row.convId === convId)) return;
  }
  let pendingKey: string | undefined;
  for (const [key, row] of messages) {
    if (row.state === 'pending' && p.clientMsgId !== null && row.clientMsgId === p.clientMsgId && row.senderUserId === p.senderUserId) {
      pendingKey = key;
      break;
    }
  }
  if (pendingKey !== undefined) {
    const row = messages.get(pendingKey)!;
    messages.set(pendingKey, {
      ...row,
      messageSeq: p.messageSeq,
      serverMsgId: p.serverMsgId,
      senderDeviceId: p.senderDeviceId,
      state: 'acked',
      createdAt: p.createdAt,
    });
    return;
  }
  const localId = ackedLocalId(convId, p.messageSeq);
  messages.set(localId, {
    localId,
    convId,
    messageSeq: p.messageSeq,
    serverMsgId: p.serverMsgId,
    senderUserId: p.senderUserId,
    senderDeviceId: p.senderDeviceId,
    clientMsgId: p.clientMsgId,
    requestKey: null,
    body: p.body,
    ...(p.attachment ? { attachment: p.attachment } : {}),
    state: 'acked',
    createdAt: p.createdAt,
  });
}

/**
 * Pure, idempotent projection of sync events onto one conversation. Never mutates its input.
 * Events are applied in eventSeq order; stops (without advancing) at a gap, an unsupported
 * event, or an event for another conversation.
 */
export function applyEvents(
  state: ConvProjection,
  events: readonly SyncEvent[],
): { state: ConvProjection; applied: number; stopped?: ProjectionStop } {
  const next: ConvProjection = {
    ...state,
    messages: new Map(state.messages),
    reactions: new Map(state.reactions),
    readState: new Map(state.readState),
  };
  let applied = 0;
  const sorted = [...events].sort((a, b) => a.eventSeq - b.eventSeq);

  for (const event of sorted) {
    if (event.convId !== next.convId) {
      return { state: next, applied, stopped: { reason: 'wrong_conv', eventSeq: event.eventSeq, convId: event.convId } };
    }
    if (event.eventSeq <= next.lastEventSeq) continue;
    if (event.eventSeq > next.lastEventSeq + 1) {
      return { state: next, applied, stopped: { reason: 'gap', expected: next.lastEventSeq + 1, got: event.eventSeq } };
    }
    if (event.payloadVersion !== EVENT_PAYLOAD_VERSION || !KNOWN_TYPES.has(event.type)) {
      return {
        state: next,
        applied,
        stopped: { reason: 'unsupported', eventSeq: event.eventSeq, type: event.type, payloadVersion: event.payloadVersion },
      };
    }

    switch (event.type) {
      case 'message_created':
        applyMessageCreated(next.messages, next.convId, event);
        next.lastMsgSeq = Math.max(next.lastMsgSeq, event.payload.messageSeq);
        break;
      case 'reaction_set': {
        const r: LocalReaction = { convId: next.convId, ...event.payload };
        const key = reactionKey(r);
        const stored = next.reactions.get(key);
        if (!stored || r.revision >= stored.revision) next.reactions.set(key, r);
        break;
      }
      case 'reaction_unset':
        next.reactions.delete(reactionKey({ convId: next.convId, ...event.payload }));
        break;
      case 'read_updated':
        next.readState.set(event.payload.userId, Math.max(next.readState.get(event.payload.userId) ?? 0, event.payload.lastReadSeq));
        break;
    }
    next.lastEventSeq = event.eventSeq;
    applied += 1;
  }
  return { state: next, applied };
}

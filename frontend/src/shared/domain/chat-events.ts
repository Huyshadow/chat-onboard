import type { StoredAttachment } from '@shared/domain/chat-domain';

export const EVENT_PAYLOAD_VERSION = 1;

/** Deterministic local id for a message first seen as a server event (no pending row to reuse). */
export const ackedLocalId = (convId: number, messageSeq: number): string => `m:${convId}:${messageSeq}`;

interface EnvelopeBase {
  convId: number;
  eventSeq: number;
  eventId: string;
  actorUserId: string;
  actorDeviceId: string | null;
  opId: string | null;
  payloadVersion: number;
  createdAt: number;
}

export type SyncEvent = EnvelopeBase &
  (
    | {
        type: 'message_created';
        payload: {
          messageSeq: number;
          serverMsgId: string;
          senderUserId: string;
          senderDeviceId: string | null;
          clientMsgId: string | null;
          body: string;
          createdAt: number;
          attachment?: StoredAttachment;
        };
      }
    | { type: 'reaction_set' | 'reaction_unset'; payload: { messageSeq: number; userId: string; reactKey: string; revision: number } }
    | { type: 'read_updated'; payload: { userId: string; lastReadSeq: number } }
  );

export interface LocalMessage {
  localId: string;
  convId: number;
  messageSeq: number | null;
  serverMsgId: string | null;
  senderUserId: string;
  senderDeviceId: string | null;
  clientMsgId: string | null;
  requestKey: string | null;
  body: string;
  attachment?: StoredAttachment;
  state: 'pending' | 'acked';
  createdAt: number;
}

export interface LocalReaction {
  convId: number;
  messageSeq: number;
  userId: string;
  reactKey: string;
  revision: number;
}

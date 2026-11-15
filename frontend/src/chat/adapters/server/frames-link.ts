import type { Actor, ServerEvent, ServerFrame, WireOp } from '@chat/application/frame-contract';
import type { EventsReply, FrameServer } from '@chat/application/frames';
import { FrameType } from './frame';
import type { InboundFrame } from './protocol';

/** The frame engine's server, on the chat socket. */
export interface FrameLink {
  server: FrameServer;
  /** Takes the frames that belong to the frame path; true when it did (then the chat engine must not see it). */
  handle(...frame: InboundFrame): boolean;
  /** The socket is gone: no reply will come. Open fetches fail and the engine's link closes. */
  disconnected(): void;
  /**
   * A message's creation, seen as DELIVER, its own ACK or a history row: handed to the engine as its
   * message_created event, so the event cursor moves past messages too and a plain message is never a gap.
   */
  messageCreated(m: { convId: number; seq: number; eventSeq: number; sender: string; senderDevice: string; opId: string }): void;
}

// The engine's "no bound yet" for a catch-up's first page; the server reads an absent bound the same way.
const NO_BOUND = Number.MAX_SAFE_INTEGER;

type Wire<T> = Omit<T, 'schema_version' | 'type'>;

// The server may log kinds this client has no use for (per-user reactions); they still move the cursor.
function eventFromWire(e: Omit<Wire<ServerEvent>, 'kind'> & { kind: string }): ServerEvent {
  return { schema_version: 1, type: 'EVENT', ...e, kind: e.kind as ServerEvent['kind'] };
}

/**
 * Maps the frame engine's FrameServer onto the chat protocol (RF-1, v4): ops go out as FRAME_SELECT/REMOVE, and
 * FRAME_ACK, FRAME_REJECT and EVENT come back in the harness shapes the engine is tested with. Catch-up is
 * EVENT_SYNC; the server answers each with an EVENT_SYNC_RESULT naming the conversation, or an ERROR naming it.
 * There is no message fetch: every chat-server event carries the message's whole frame state.
 */
export function createFrameLink(send: (type: FrameType, payload: unknown) => boolean): FrameLink {
  let open: { onFrame(f: ServerFrame): void; onClose(): void } | null = null;
  // Per conversation, the callbacks of its fetches in the order they were sent (the engine has one at a time).
  const fetches = new Map<string, ((r: EventsReply) => void)[]>();
  // Op ids this link sent, so an ERROR about one (retry, rate_limited) is known to be the frame path's.
  const sentOps = new Set<string>();

  function settle(convId: string, r: EventsReply): boolean {
    const queue = fetches.get(convId);
    const cb = queue?.shift();
    if (queue?.length === 0) fetches.delete(convId);
    cb?.(r);
    return cb !== undefined;
  }

  return {
    server: {
      connect(_actor: Actor, onFrame, onClose) {
        open = { onFrame, onClose };
        const mine = open;
        return {
          send(op: WireOp) {
            const { schema_version: _v, type, ...payload } = op;
            sentOps.add(op.op_id);
            if (sentOps.size > 1000) sentOps.delete(sentOps.values().next().value as string);
            send(type === 'FRAME_SELECT' ? FrameType.FrameSelect : FrameType.FrameRemove, payload);
          },
          close() {
            if (open === mine) open = null;
          },
        };
      },
      fetchEvents(_actor, req, cb) {
        const payload = {
          conversation_id: req.convId,
          after_event_seq: String(req.after),
          ...(req.through < NO_BOUND && { through_event_seq: String(req.through) }),
          limit: req.limit,
        };
        if (!send(FrameType.EventSync, payload)) {
          cb({ ok: false });
          return;
        }
        const queue = fetches.get(req.convId) ?? [];
        queue.push(cb);
        fetches.set(req.convId, queue);
      },
    },
    handle(...[type, payload]: InboundFrame): boolean {
      switch (type) {
        case FrameType.FrameAck:
          open?.onFrame({ schema_version: 1, type: 'ACK', ...payload });
          return true;
        case FrameType.FrameReject:
          open?.onFrame({ schema_version: 1, type: 'REJECT', ...payload });
          return true;
        case FrameType.Event:
          open?.onFrame(eventFromWire(payload));
          return true;
        case FrameType.EventSyncResult:
          settle(payload.conversation_id, { ok: true, events: (payload.events ?? []).map(eventFromWire), highWater: Number(payload.high_water) });
          return true;
        case FrameType.Error:
          if (payload.ref !== undefined) return sentOps.has(payload.ref);
          // A failed SYNC and a failed EVENT_SYNC look alike (an ERROR naming the conversation). Both paths see
          // it: the open fetch fails (the engine pauses and retries), and the chat engine ignores it unless its
          // own catch-up of that conversation is running.
          if (payload.conv_id !== undefined) settle(String(payload.conv_id), { ok: false });
          return false;
        default:
          return false;
      }
    },
    messageCreated(m) {
      if (m.eventSeq <= 0) return;
      open?.onFrame({
        schema_version: 1, type: 'EVENT', conversation_id: String(m.convId), event_seq: String(m.eventSeq), kind: 'message_created',
        message_seq: String(m.seq), actor_user_id: m.sender, actor_device_id: m.senderDevice, op_id: m.opId,
        frame_asset_id: null, frame_revision: '0', is_noop: false,
      });
    },
    disconnected() {
      const pending = [...fetches.values()].flat();
      fetches.clear();
      for (const cb of pending) cb({ ok: false });
      const was = open;
      open = null;
      was?.onClose();
    },
  };
}

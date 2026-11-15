import type { AckFrame, RejectCode, RejectFrame, ServerEvent, WireOp } from './contract';

export interface Actor {
  userId: string;
  deviceId: string;
}

type Outcome = 'APPLIED' | 'NOOP' | RejectCode;

interface FrameState {
  frameId: string | null;
  revision: number;
}

interface Received {
  actor: Actor;
  op: WireOp;
  outcome: Outcome;
  at: number;
}

interface Conversation {
  members: Set<string>;
  messageCount: number;
  eventCount: number;
  // Recalled message seqs: their frame is cleared and frame ops on them are UNKNOWN_MESSAGE.
  recalled: Set<number>;
}

export interface SpecCore {
  addMember(convId: string, userId: string): void;
  // The member leaves: they lose access, and a frame they own opens to any member.
  removeMember(convId: string, userId: string): void;
  // Recall clears the message's frame and owner; its revision stays (as messages.reaction_revision does).
  recall(convId: string, seq: number): void;
  seedMessages(convId: string, count: number): void;
  isMember(actor: Actor, convId: string): boolean;
  apply(actor: Actor, op: WireOp, at: number): { reply: AckFrame | RejectFrame; event?: ServerEvent };
  eventsAfter(actor: Actor, convId: string, after: number, through: number, limit: number): ServerEvent[];
  highWater(convId: string): number;
  message(actor: Actor, convId: string, seq: number): { frame_asset_id: string | null; frame_revision: number } | null;
  inspect(): {
    frames: Map<string, FrameState>;
    // conv:seq -> the user who set the frame. Only they may replace or remove it while they are a member.
    owners: Map<string, string>;
    events: ServerEvent[];
    ops: Map<string, number>;
    usage: Map<string, Map<string, number>>;
    received: Received[];
  };
}

// "love@1" -> "love"
function frameKeyOf(assetId: string): string {
  const at = assetId.indexOf('@');
  return at < 0 ? assetId : assetId.slice(0, at);
}

function fingerprint(op: WireOp): string {
  return JSON.stringify([
    op.conversation_id,
    op.message_seq,
    op.type === 'FRAME_SELECT' ? op.frame_asset_id : null,
    op.base_revision,
  ]);
}

export function createSpecCore(catalog: string[]): SpecCore {
  const known = new Set(catalog);
  const conversations = new Map<string, Conversation>();
  const frames = new Map<string, FrameState>();
  const owners = new Map<string, string>();
  const events: ServerEvent[] = [];
  const ops = new Map<string, number>();
  const usage = new Map<string, Map<string, number>>();
  const received: Received[] = [];
  const dedup = new Map<string, { fingerprint: string; ack: AckFrame }>();

  function conversation(convId: string): Conversation {
    let conv = conversations.get(convId);
    if (!conv) {
      conv = { members: new Set(), messageCount: 0, eventCount: 0, recalled: new Set() };
      conversations.set(convId, conv);
    }
    return conv;
  }

  function appendEvent(conv: Conversation, event: Omit<ServerEvent, 'schema_version' | 'type' | 'event_seq'>): ServerEvent {
    conv.eventCount += 1;
    const full: ServerEvent = {
      schema_version: 1,
      type: 'EVENT',
      event_seq: String(conv.eventCount),
      ...event,
    };
    events.push(full);
    return full;
  }

  function reject(op: WireOp, code: RejectCode, current?: FrameState): RejectFrame {
    const reply: RejectFrame = { schema_version: 1, type: 'REJECT', op_id: op.op_id, code };
    if (current) reply.current = { frame_asset_id: current.frameId, frame_revision: String(current.revision) };
    return reply;
  }

  function apply(actor: Actor, op: WireOp, at: number): { reply: AckFrame | RejectFrame; event?: ServerEvent } {
    const result = decide(actor, op);
    received.push({
      actor: { ...actor },
      op,
      outcome: result.reply.type === 'ACK' ? result.reply.outcome : result.reply.code,
      at,
    });
    return result;
  }

  function decide(actor: Actor, op: WireOp): { reply: AckFrame | RejectFrame; event?: ServerEvent } {
    const conv = conversations.get(op.conversation_id);
    if (!conv || !conv.members.has(actor.userId)) return { reply: reject(op, 'FORBIDDEN') };

    const dedupKey = [actor.userId, actor.deviceId, op.type, op.op_id].join('\u0000');
    const prior = dedup.get(dedupKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint(op)) return { reply: reject(op, 'ID_REUSE') };
      return { reply: { ...prior.ack } };
    }

    // Owner rule, checked before the message and the revision (server Decide order): only the member who set
    // the frame may replace or remove it. An empty frame, or one whose owner left, is open to any member.
    const messageSeq = Number(op.message_seq);
    const frameKey = `${op.conversation_id}:${messageSeq}`;
    const state = frames.get(frameKey) ?? { frameId: null, revision: 0 };
    const owner = owners.get(frameKey);
    if (owner !== undefined && owner !== actor.userId && conv.members.has(owner)) {
      return { reply: reject(op, 'FORBIDDEN', state) };
    }

    if (
      !Number.isInteger(messageSeq) ||
      messageSeq < 1 ||
      messageSeq > conv.messageCount ||
      conv.recalled.has(messageSeq)
    ) {
      return { reply: reject(op, 'UNKNOWN_MESSAGE') };
    }
    if (op.type === 'FRAME_SELECT' && !known.has(op.frame_asset_id)) {
      return { reply: reject(op, 'UNKNOWN_FRAME') };
    }

    if (op.base_revision !== String(state.revision)) return { reply: reject(op, 'CONFLICT', state) };

    const target = op.type === 'FRAME_SELECT' ? op.frame_asset_id : null;
    const isNoop = state.frameId === target;
    if (!isNoop) {
      state.frameId = target;
      state.revision += 1;
      frames.set(frameKey, state);
      if (target === null) owners.delete(frameKey);
      else owners.set(frameKey, actor.userId);
      if (target !== null) {
        const perUser = usage.get(actor.userId) ?? new Map<string, number>();
        const key = frameKeyOf(target);
        perUser.set(key, (perUser.get(key) ?? 0) + 1);
        usage.set(actor.userId, perUser);
      }
    }

    const event = appendEvent(conv, {
      conversation_id: op.conversation_id,
      kind: op.type === 'FRAME_SELECT' ? 'frame_selected' : 'frame_removed',
      message_seq: String(messageSeq),
      actor_user_id: actor.userId,
      actor_device_id: actor.deviceId,
      op_id: op.op_id,
      frame_asset_id: state.frameId,
      frame_revision: String(state.revision),
      is_noop: isNoop,
    });
    const ack: AckFrame = {
      schema_version: 1,
      type: 'ACK',
      op_id: op.op_id,
      outcome: isNoop ? 'NOOP' : 'APPLIED',
      conversation_id: op.conversation_id,
      message_seq: String(messageSeq),
      event_seq: event.event_seq,
      frame_asset_id: state.frameId,
      frame_revision: String(state.revision),
    };
    dedup.set(dedupKey, { fingerprint: fingerprint(op), ack });
    ops.set(op.op_id, (ops.get(op.op_id) ?? 0) + 1);
    return { reply: { ...ack }, event };
  }

  return {
    addMember(convId, userId) {
      conversation(convId).members.add(userId);
    },
    removeMember(convId, userId) {
      conversations.get(convId)?.members.delete(userId);
    },
    recall(convId, seq) {
      const conv = conversations.get(convId);
      if (!conv || seq < 1 || seq > conv.messageCount) return;
      conv.recalled.add(seq);
      const key = `${convId}:${seq}`;
      const state = frames.get(key);
      if (state) state.frameId = null;
      owners.delete(key);
    },
    seedMessages(convId, count) {
      const conv = conversation(convId);
      const author = conv.members.values().next().value ?? '';
      for (let i = 0; i < count; i += 1) {
        conv.messageCount += 1;
        appendEvent(conv, {
          conversation_id: convId,
          kind: 'message_created',
          message_seq: String(conv.messageCount),
          actor_user_id: author,
          actor_device_id: '',
          op_id: `seed-${convId}-${conv.messageCount}`,
          frame_asset_id: null,
          frame_revision: '0',
          is_noop: false,
        });
      }
    },
    isMember(actor, convId) {
      return conversations.get(convId)?.members.has(actor.userId) ?? false;
    },
    apply,
    eventsAfter(actor, convId, after, through, limit) {
      if (!conversations.get(convId)?.members.has(actor.userId)) return [];
      return events
        .filter((e) => {
          const seq = Number(e.event_seq);
          return e.conversation_id === convId && seq > after && seq <= through;
        })
        .slice(0, limit);
    },
    highWater(convId) {
      return conversations.get(convId)?.eventCount ?? 0;
    },
    message(actor, convId, seq) {
      const conv = conversations.get(convId);
      if (!conv || !conv.members.has(actor.userId) || !Number.isInteger(seq) || seq < 1 || seq > conv.messageCount) {
        return null;
      }
      const state = frames.get(`${convId}:${seq}`);
      return { frame_asset_id: state?.frameId ?? null, frame_revision: state?.revision ?? 0 };
    },
    inspect() {
      return { frames, owners, events, ops, usage, received };
    },
  };
}

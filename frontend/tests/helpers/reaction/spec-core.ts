import { KR1, type AckFrame, type RejectCode, type RejectFrame, type ServerEvent, type WireOp } from './contract';

export interface Actor {
  userId: string;
  deviceId: string;
}

type Outcome = 'APPLIED' | 'NOOP' | RejectCode;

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
  // Recalled message seqs: their reacts are dropped and react ops on them are UNKNOWN_MESSAGE.
  recalled: Set<number>;
}

/** A message's reacts on the server: user -> react key -> count, and the revision (+1 per accepted add or clear). */
export interface ServerReacts {
  counts: Map<string, Map<string, number>>;
  revision: number;
}

export interface SpecCore {
  addMember(convId: string, userId: string): void;
  removeMember(convId: string, userId: string): void;
  // Recall drops the message's reacts; its revision stays (as messages.reaction_revision does).
  recall(convId: string, seq: number): void;
  seedMessages(convId: string, count: number): void;
  isMember(actor: Actor, convId: string): boolean;
  apply(actor: Actor, op: WireOp, at: number): { reply: AckFrame | RejectFrame; event?: ServerEvent };
  eventsAfter(actor: Actor, convId: string, after: number, through: number, limit: number): ServerEvent[];
  highWater(convId: string): number;
  /** A message as a history page carries it: every member's counts and the revision. Null for a non-member. */
  message(actor: Actor, convId: string, seq: number): { rows: { userId: string; reactKey: string; count: number }[]; revision: number } | null;
  inspect(): {
    reacts: Map<string, ServerReacts>;
    events: ServerEvent[];
    // op id -> times committed
    ops: Map<string, number>;
    // user -> react key -> taps accepted (the usage report counts taps)
    usage: Map<string, Map<string, number>>;
    received: Received[];
  };
}

// "love@1" -> "love"
export function reactKeyOfId(reactId: string): string {
  const at = reactId.indexOf('@');
  return at < 0 ? reactId : reactId.slice(0, at);
}

function fingerprint(op: WireOp): string {
  return JSON.stringify([op.type, op.conversation_id, op.message_seq, op.type === 'REACT_ADD' ? [op.react_id, op.delta] : null]);
}

/** The server rules of domain/reaction Decide (MR-1), in the same order: dedupe, member, message, react, cap. */
export function createSpecCore(catalog: string[]): SpecCore {
  const known = new Set(catalog);
  const conversations = new Map<string, Conversation>();
  const reacts = new Map<string, ServerReacts>();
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

  function reactsOf(key: string): ServerReacts {
    let r = reacts.get(key);
    if (!r) {
      r = { counts: new Map(), revision: 0 };
      reacts.set(key, r);
    }
    return r;
  }

  function appendEvent(conv: Conversation, event: Omit<ServerEvent, 'schema_version' | 'type' | 'event_seq'>): ServerEvent {
    conv.eventCount += 1;
    const full: ServerEvent = { schema_version: 1, type: 'EVENT', event_seq: String(conv.eventCount), ...event };
    events.push(full);
    return full;
  }

  const reject = (op: WireOp, code: RejectCode): RejectFrame => ({ schema_version: 1, type: 'REJECT', op_id: op.op_id, code });

  function apply(actor: Actor, op: WireOp, at: number): { reply: AckFrame | RejectFrame; event?: ServerEvent } {
    const result = decide(actor, op);
    received.push({ actor: { ...actor }, op, outcome: result.reply.type === 'ACK' ? result.reply.outcome : result.reply.code, at });
    return result;
  }

  function decide(actor: Actor, op: WireOp): { reply: AckFrame | RejectFrame; event?: ServerEvent } {
    // Dedupe first, so a retry always gets its first answer, even after the sender lost access.
    const dedupKey = [actor.userId, actor.deviceId, op.op_id].join('\u0000');
    const prior = dedup.get(dedupKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint(op)) return { reply: reject(op, 'ID_REUSE') };
      return { reply: { ...prior.ack } };
    }
    const conv = conversations.get(op.conversation_id);
    if (!conv || !conv.members.has(actor.userId)) return { reply: reject(op, 'FORBIDDEN') };
    const messageSeq = Number(op.message_seq);
    if (!Number.isInteger(messageSeq) || messageSeq < 1 || messageSeq > conv.messageCount || conv.recalled.has(messageSeq)) {
      return { reply: reject(op, 'UNKNOWN_MESSAGE') };
    }
    const msgKey = `${op.conversation_id}:${messageSeq}`;
    const state = reactsOf(msgKey);
    const mine = state.counts.get(actor.userId) ?? new Map<string, number>();

    let reactKey: string | null = null;
    let count = 0;
    let noop: boolean;
    if (op.type === 'REACT_ADD') {
      if (!known.has(op.react_id)) return { reply: reject(op, 'UNKNOWN_FRAME') };
      reactKey = reactKeyOfId(op.react_id);
      const before = mine.get(reactKey) ?? 0;
      const accepted = Math.min(Number(op.delta), Math.max(KR1.tapCap - before, 0));
      count = before + accepted;
      noop = accepted === 0;
      if (!noop) {
        mine.set(reactKey, count);
        state.counts.set(actor.userId, mine);
        const perUser = usage.get(actor.userId) ?? new Map<string, number>();
        perUser.set(reactKey, (perUser.get(reactKey) ?? 0) + accepted);
        usage.set(actor.userId, perUser);
      }
    } else {
      noop = mine.size === 0;
      state.counts.delete(actor.userId);
    }
    if (!noop) state.revision += 1;

    const event = appendEvent(conv, {
      conversation_id: op.conversation_id,
      kind: op.type === 'REACT_ADD' ? 'reaction_added' : 'reactions_cleared',
      message_seq: String(messageSeq),
      actor_user_id: actor.userId,
      actor_device_id: actor.deviceId,
      op_id: op.op_id,
      react_key: reactKey,
      count: String(count),
      revision: String(state.revision),
      is_noop: noop,
    });
    const ack: AckFrame = {
      schema_version: 1,
      type: 'ACK',
      op_id: op.op_id,
      outcome: noop ? 'NOOP' : 'APPLIED',
      conversation_id: op.conversation_id,
      message_seq: String(messageSeq),
      event_seq: event.event_seq,
      react_key: reactKey,
      count: String(count),
      revision: String(state.revision),
      ...(reactKey !== null && count >= KR1.tapCap && { capped: true }),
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
      reacts.get(`${convId}:${seq}`)?.counts.clear();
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
          react_key: null,
          count: '0',
          revision: '0',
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
      if (!conv || !conv.members.has(actor.userId) || !Number.isInteger(seq) || seq < 1 || seq > conv.messageCount) return null;
      const state = reacts.get(`${convId}:${seq}`);
      const rows: { userId: string; reactKey: string; count: number }[] = [];
      for (const [userId, perKey] of state?.counts ?? []) for (const [reactKey, count] of perKey) rows.push({ userId, reactKey, count });
      return { rows, revision: state?.revision ?? 0 };
    },
    inspect() {
      return { reacts, events, ops, usage, received };
    },
  };
}

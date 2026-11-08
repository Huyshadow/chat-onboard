import type { Scheduler } from '../../../src/platform/scheduler';
import type { AckFrame, RejectFrame, ServerEvent, ServerFrame, WireOp } from './contract';
import { createSpecCore, type Actor, type SpecCore } from './spec-core';

export interface Faults {
  dropAckRate: number;
  duplicateEventRate: number;
  reorderEventRate: number;
  disconnectRate: number;
}

export interface SpecServerOptions {
  random: () => number;
  schedule: Scheduler;
  // Vitest passes the fake scheduler's now; the bridge passes Date.now. Feeds apply's `at`.
  now: () => number;
  oneWayMs: number;
  jitterMs: number;
  faults?: Partial<Faults>;
  catalog: string[];
}

type EventsReply = { ok: true; events: ServerEvent[]; highWater: number } | { ok: false };
type MessageReply = { ok: true; frameId: string | null; revision: number } | { ok: false };

export interface SpecServer {
  core: SpecCore;
  faults: Faults;
  connect(
    actor: Actor,
    onFrame: (f: ServerFrame) => void,
    onClose: () => void,
  ): { send(op: WireOp): void; close(): void };
  fetchEvents(
    actor: Actor,
    req: { convId: string; after: number; through: number; limit: number },
    cb: (r: EventsReply) => void,
  ): void;
  fetchMessage(actor: Actor, req: { convId: string; seq: number }, cb: (r: MessageReply) => void): void;
  failFetch(nth: number): void;
  // Applies an op now, fans its event out like a normal accepted op; the reply goes to no link.
  inject(actor: Actor, op: WireOp): AckFrame | RejectFrame;
}

interface Link {
  actor: Actor;
  onFrame: (f: ServerFrame) => void;
  onClose: () => void;
  closed: boolean;
  timers: Set<() => void>;
  held?: { frame: ServerEvent; copies: number; cancel: () => void };
}

export function createSpecServer(o: SpecServerOptions): SpecServer {
  const core = createSpecCore(o.catalog);
  const faults: Faults = { dropAckRate: 0, duplicateEventRate: 0, reorderEventRate: 0, disconnectRate: 0, ...o.faults };
  const links = new Set<Link>();
  let fetchCount = 0;
  const failing = new Set<number>();

  const latency = () => o.oneWayMs + (o.random() * 2 - 1) * o.jitterMs;
  const hit = (rate: number) => o.random() < rate;

  // Schedules fn on the link's timer list so closing the link drops it.
  function later(link: Link, ms: number, fn: () => void): () => void {
    let cancel = () => {};
    const done = () => link.timers.delete(cancel);
    cancel = o.schedule(() => {
      done();
      fn();
    }, ms);
    link.timers.add(cancel);
    return () => {
      cancel();
      done();
    };
  }

  function shutLink(link: Link, notify: boolean) {
    if (link.closed) return;
    link.closed = true;
    links.delete(link);
    for (const cancel of [...link.timers]) cancel();
    link.timers.clear();
    link.held = undefined;
    if (notify) link.onClose();
  }

  function emit(link: Link, frame: ServerFrame) {
    link.onFrame(structuredClone(frame));
  }

  function releaseHeld(link: Link) {
    const held = link.held;
    if (!held) return;
    held.cancel();
    link.held = undefined;
    for (let i = 0; i < held.copies; i += 1) emit(link, held.frame);
  }

  // Every draw for a delivery happens here, in fixed order: latency, fault draws, disconnect.
  function deliver(link: Link, frame: ServerFrame) {
    if (link.closed) return;
    const delay = latency();
    const isEvent = frame.type === 'EVENT';
    const drop = frame.type === 'ACK' && hit(faults.dropAckRate);
    const duplicate = isEvent && hit(faults.duplicateEventRate);
    const reorder = isEvent && hit(faults.reorderEventRate);
    const disconnect = hit(faults.disconnectRate);
    if (drop) return;
    later(link, delay, () => {
      if (disconnect) {
        shutLink(link, true);
        return;
      }
      const copies = duplicate ? 2 : 1;
      if (isEvent && reorder && !link.held) {
        const held = { frame, copies, cancel: () => {} };
        held.cancel = later(link, 2 * o.oneWayMs, () => releaseHeld(link));
        link.held = held;
        return;
      }
      for (let i = 0; i < copies; i += 1) emit(link, frame);
      if (isEvent) releaseHeld(link);
    });
  }

  function fanOut(event: ServerEvent) {
    for (const other of [...links]) if (core.isMember(other.actor, event.conversation_id)) deliver(other, event);
  }

  function fetchLater<T>(compute: () => T, cb: (r: T | { ok: false }) => void) {
    fetchCount += 1;
    const fail = failing.delete(fetchCount);
    const out = latency();
    o.schedule(() => {
      const result = fail ? ({ ok: false } as const) : compute();
      o.schedule(() => cb(result), latency());
    }, out);
  }

  return {
    core,
    faults,
    connect(actor, onFrame, onClose) {
      const link: Link = { actor, onFrame, onClose, closed: false, timers: new Set() };
      links.add(link);
      return {
        send(op) {
          if (link.closed) return;
          const sent = structuredClone(op);
          o.schedule(() => {
            const { reply, event } = core.apply(actor, sent, o.now());
            deliver(link, reply);
            if (!event) return;
            fanOut(event);
          }, latency());
        },
        close() {
          shutLink(link, false);
        },
      };
    },
    fetchEvents(actor, req, cb) {
      fetchLater<EventsReply>(
        () => ({
          ok: true,
          events: structuredClone(core.eventsAfter(actor, req.convId, req.after, req.through, req.limit)),
          highWater: core.highWater(req.convId),
        }),
        cb,
      );
    },
    fetchMessage(actor, req, cb) {
      fetchLater<MessageReply>(() => {
        const m = core.message(actor, req.convId, req.seq);
        return { ok: true, frameId: m?.frame_asset_id ?? null, revision: m?.frame_revision ?? 0 };
      }, cb);
    },
    failFetch(nth) {
      failing.add(fetchCount + nth);
    },
    inject(actor, op) {
      const { reply, event } = core.apply(actor, structuredClone(op), o.now());
      if (event) fanOut(event);
      return reply;
    },
  };
}

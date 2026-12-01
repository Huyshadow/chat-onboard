import { createClientIdClock, type ClientIdClock } from './client-id';

/** Ruling R5: per chat, the Page refuses a new message while this many of that chat's are unsent (pending or held). */
export const MAX_PENDING_PER_CHAT = 50;

/** ENGINE_READY (spec §6.3): the engine has the DB, its unsent rows and the clock it may hand out ids after. */
export interface EngineReady {
  /** max(the DB's highest client_msg_id of this device, HELLO_OK.last_client_msg_id) (F3). */
  last: number;
  /** Server clock minus device clock, ms. */
  serverOffset: number;
  /** Crash-recovered rows, in id order. */
  unsent: readonly { clientMsgId: string; convId: number; status: string }[];
}

/** One message as the Page hands it to the engine. `held`: it was drawn before ENGINE_READY and goes after recovered rows. */
export interface PageMessage<A = never> {
  /** The bubble the Page drew for it (stable across a retry). */
  key: string;
  convId: number;
  body: string;
  clientMsgId: string;
  ts: number;
  held: boolean;
  attachment?: A;
}

export type SubmitResult<R> =
  | { ok: false; reason: 'too_fast' }
  /** `key` names the bubble the Page drew; `done` settles once the engine answered the hand-over. */
  | { ok: true; key: string; done: Promise<{ message: PageMessage<never>; result: R }> };

export interface PageSubmissionDeps<R> {
  now?: () => number;
  /** Hands a minted message to the engine (IPC on desktop, the Worker on the web). Called in id order. */
  dispatch(message: PageMessage<never>): Promise<R>;
  /** Emitted when the Page refuses a message before minting it (v1/6 shows the toast). */
  sendRefused?(event: { convId: number; reason: 'too_fast' }): void;
}

export interface PageSubmission<R> {
  /** Arms the clock (or re-arms it after an engine restart) and sends what was held, in id order. */
  engineReady(ready: EngineReady): void;
  /** The engine went away (crash, restart, sign-out): new messages are held until the next ENGINE_READY. */
  engineGone(): void;
  /** The engine's published count of a chat's unsent rows. */
  sendState(convId: number, pending: number): void;
  submit(input: { convId: number; body: string }): SubmitResult<R>;
  /**
   * An id for a message the caller hands over itself (an attachment: the id is minted before the file picker opens).
   * Refused like `submit`; never held, since nothing can be drawn before the pick.
   */
  reserve(convId: number): { ok: false; reason: 'too_fast' | 'not_ready' } | { ok: true; clientMsgId: string; ts: number };
  /** A retry of the hand-over (the IPC call timed out or failed): the same id and ts, never a new one. */
  resend(message: PageMessage<never>): Promise<R>;
  pending(convId: number): number;
  readonly armed: boolean;
}

interface Held<R> {
  key: string;
  convId: number;
  body: string;
  resolve(value: { message: PageMessage<never>; result: R }): void;
  reject(error: unknown): void;
}

/**
 * The Page side of the v1 send path: the id clock lives here (R13: one window), so the engine never mints or rewrites
 * an id. Before ENGINE_READY new messages are drawn and held without an id; ENGINE_READY gives each an id after `last`,
 * in the order they were typed.
 */
export function createPageSubmission<R>(deps: PageSubmissionDeps<R>): PageSubmission<R> {
  const now = deps.now ?? Date.now;
  let clock: ClientIdClock | null = null;
  let highest = 0;
  let keys = 0;
  const held: Held<R>[] = [];
  const reported = new Map<number, number>();
  // Handed to the engine and not answered yet: the engine's count does not include them for sure.
  const inFlight = new Map<number, number>();

  const bump = (map: Map<number, number>, convId: number, by: number) => {
    const next = (map.get(convId) ?? 0) + by;
    if (next > 0) map.set(convId, next);
    else map.delete(convId);
  };

  function pending(convId: number): number {
    return (reported.get(convId) ?? 0) + (inFlight.get(convId) ?? 0) + held.filter((h) => h.convId === convId).length;
  }

  function hand(message: PageMessage<never>): Promise<R> {
    bump(inFlight, message.convId, 1);
    let work: Promise<R>;
    try {
      work = deps.dispatch(message);
    } catch (error) {
      work = Promise.reject(error);
    }
    void work.then(() => undefined, () => undefined).finally(() => bump(inFlight, message.convId, -1));
    return work;
  }

  function mint(key: string, convId: number, body: string, isHeld: boolean): PageMessage<never> {
    const clientMsgId = clock!.next();
    highest = Math.max(highest, clock!.last);
    return { key, convId, body, clientMsgId, ts: Number(clientMsgId), held: isHeld };
  }

  return {
    engineReady(ready) {
      // The Page outlives an engine restart: an id it already handed out is never handed out again.
      const last = Math.max(highest, Number.isSafeInteger(ready.last) ? ready.last : 0);
      clock = createClientIdClock({ now, last, offset: ready.serverOffset });
      reported.clear();
      for (const row of ready.unsent) if (row.status !== 'failed') bump(reported, row.convId, 1);
      for (const h of held.splice(0)) {
        const message = mint(h.key, h.convId, h.body, true);
        hand(message).then((result) => h.resolve({ message, result }), h.reject);
      }
    },
    engineGone() {
      clock = null;
    },
    sendState(convId, count) {
      if (count > 0) reported.set(convId, count);
      else reported.delete(convId);
    },
    submit({ convId, body }) {
      if (pending(convId) >= MAX_PENDING_PER_CHAT) {
        deps.sendRefused?.({ convId, reason: 'too_fast' });
        return { ok: false, reason: 'too_fast' };
      }
      const key = `p${++keys}`;
      if (!clock) {
        const done = new Promise<{ message: PageMessage<never>; result: R }>((resolve, reject) => {
          held.push({ key, convId, body, resolve, reject });
        });
        return { ok: true, key, done };
      }
      const message = mint(key, convId, body, false);
      return { ok: true, key, done: hand(message).then((result) => ({ message, result })) };
    },
    reserve(convId) {
      if (pending(convId) >= MAX_PENDING_PER_CHAT) {
        deps.sendRefused?.({ convId, reason: 'too_fast' });
        return { ok: false, reason: 'too_fast' };
      }
      if (!clock) return { ok: false, reason: 'not_ready' };
      const { clientMsgId, ts } = mint(`a${++keys}`, convId, '', false);
      return { ok: true, clientMsgId, ts };
    },
    resend(message) {
      return hand(message);
    },
    pending,
    get armed() {
      return clock !== null;
    },
  };
}

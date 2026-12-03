// Reaction observability, client side (spec families 1 and 2). One event = the envelope below + the fields of the event. Observing is
// a test harness switch: it is off unless CHAT_OBSERVE=1 (desktop env) or ?observe=1 (web URL), and `noopObserver` is what every
// module gets by default. This file is plain values and Web Crypto only, so the Page, the chat process and the browser Worker all use it.
//
// Privacy: an event names ids, the react key, counts and times. Never a message body or a file name; the user is a short hash.

export const OBSERVE_SCHEMA_VERSION = 1;
/** The wire version the client speaks (v11). Informational; the envelope says it so a run's events can be told apart. */
export const OBSERVE_PROTO_VERSION = 11;

/** The envelope fields of the spec. `op_id` is the client_react_id; `(msg_id, rev)` identifies one commit exactly. */
export interface Envelope {
  event_id: string;
  /** This device's clocks: `wall` is Date.now(), `mono` is performance.now() (ordering inside one process). */
  ts_client: { wall: number; mono: number };
  /** Set by the collector's side (the core's clock), never here. */
  ts_server?: number;
  trace_id?: string;
  op_id?: string;
  attempt?: number;
  conv_id?: number;
  msg_id?: number | null;
  user_hash?: string;
  device_id?: string;
  session_id?: string;
  app_version?: string;
  proto_version?: number;
  schema_version: 1;
  run_id?: string;
}

export type ObserveEvent = Envelope & { event: string; [k: string]: unknown };

export interface ReactObserver {
  emit(event: string, fields: Record<string, unknown>): void;
}

export const noopObserver: ReactObserver = { emit: () => undefined };

/** What the composition root knows about this session; every field is optional and left out of the event when absent. */
export interface ObserveContext {
  user_hash?: string;
  device_id?: string;
  session_id?: string;
  app_version?: string;
  proto_version?: number;
  run_id?: string;
}

const uuid = (): string => globalThis.crypto.randomUUID();

/** One event: the envelope, then the event's own fields (they may name envelope fields such as op_id or conv_id). Undefined values are dropped. */
export function makeEvent(event: string, fields: Record<string, unknown>, ctx: ObserveContext): ObserveEvent {
  const out: Record<string, unknown> = {
    event_id: uuid(),
    ts_client: { wall: Date.now(), mono: globalThis.performance.now() },
    schema_version: OBSERVE_SCHEMA_VERSION,
    ...ctx,
    ...fields,
    event,
  };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out as ObserveEvent;
}

export interface ObserveOptions {
  /** Where an event goes. A sink that throws never reaches the caller. */
  sink(event: ObserveEvent): void;
  /** The signed-in user and device, read at each event (a Page learns them after the observer is built). */
  who?(): { user?: string; device?: string } | undefined;
  app_version?: string;
  proto_version?: number;
  run_id?: string;
}

/** The first 12 hex of sha256(text). Async (Web Crypto), so the observer caches it and never waits for it. */
export async function userHashOf(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 12);
}

export function createObserver(opts: ObserveOptions): ReactObserver {
  const session_id = uuid();
  // user -> hash; null while the digest runs. An event that comes first leaves user_hash out rather than block.
  const hashes = new Map<string, string | null>();
  const hashOf = (user: string | undefined): string | undefined => {
    if (!user) return undefined;
    const held = hashes.get(user);
    if (held !== undefined) return held ?? undefined;
    hashes.set(user, null);
    userHashOf(user).then((h) => hashes.set(user, h), () => hashes.delete(user));
    return undefined;
  };
  return {
    emit(event, fields) {
      try {
        const who = opts.who?.();
        opts.sink(makeEvent(event, fields, {
          user_hash: hashOf(who?.user),
          device_id: who?.device,
          session_id,
          app_version: opts.app_version,
          proto_version: opts.proto_version ?? OBSERVE_PROTO_VERSION,
          run_id: opts.run_id,
        }));
      } catch {
        // Observing must never break what it watches.
      }
    },
  };
}

/** What turns observing on: the run it belongs to, when the harness named one. Presence of the object is the switch. */
export interface ObserveSwitch {
  runId?: string;
  /** The collector's base URL (`?observe_url=` / CHAT_OBSERVE_URL); absent: the sink's default (http://127.0.0.1:7090). */
  url?: string;
}

/** Only an http(s) URL is taken: the sink never posts to a scheme the harness did not mean. */
const collectorUrl = (raw: string | null | undefined): string | undefined => (raw && /^https?:\/\//i.test(raw) ? raw : undefined);

/** Web / renderer: `?observe=1` (and `?run_id=`) in the page URL. Anything else leaves it off. */
export function observeFromSearch(search: string | undefined): ObserveSwitch | undefined {
  if (!search) return undefined;
  const params = new URLSearchParams(search);
  if (params.get('observe') !== '1') return undefined;
  const runId = params.get('run_id');
  const url = collectorUrl(params.get('observe_url'));
  return { ...(runId && { runId }), ...(url && { url }) };
}

/** The variables that switch observing on or tune it. A packaged build removes them from what its child processes inherit. */
const OBSERVE_ENV_KEYS = ['CHAT_OBSERVE', 'CHAT_OBSERVE_URL', 'OKR_RUN_ID'] as const;

/**
 * Desktop: CHAT_OBSERVE=1 (and OKR_RUN_ID) in the environment. A packaged build (`app.isPackaged`, passed by the main process, which is
 * the only one that knows) never observes: the variables alone must not turn a shipped app into one that samples itself and posts events.
 */
export function observeFromEnv(env: Record<string, string | undefined>, packaged = false): ObserveSwitch | undefined {
  if (packaged || env.CHAT_OBSERVE !== '1') return undefined;
  const runId = env.OKR_RUN_ID;
  const url = collectorUrl(env.CHAT_OBSERVE_URL);
  return { ...(runId && { runId }), ...(url && { url }) };
}

/** A copy of `env` without the observe variables: what the main process of a packaged build gives the chat process it forks. */
export function stripObserveEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const copy = { ...env };
  for (const key of OBSERVE_ENV_KEYS) delete copy[key];
  return copy;
}

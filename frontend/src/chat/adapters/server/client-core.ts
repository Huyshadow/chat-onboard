import { backoffDelay } from '@chat/application/backoff';
import type { Engine } from './engine';
import { encodeFrame, FrameDecoder, FrameType } from './frame';
import { parseInbound, PROTOCOL_VERSION } from './protocol';
import type { ByteSocket, Connect } from './socket';

export type ConnState = 'offline' | 'connecting' | 'syncing' | 'online' | 'signedOut';

export interface ChatAddress { host: string; port: number }

/** FNV-1a 32-bit of the device id modulo the server count: a device always tries the same server first,
 * and different devices spread over the list without the clients coordinating. */
export function startIndex(device: string, n: number): number {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(device)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  return h % n;
}

export interface ClientOptions {
  /** The chat servers, tried in turn: each failed connect moves to the next, wrapping. */
  servers: ChatAddress[];
  /** A valid access token, asked for before every dial. Rejecting with `code: 'session_ended'` signs the
   * client out; any other rejection counts as a failed connect. */
  getToken(): Promise<string>;
  user: string;
  device: string;
  /** How far this device applied its update log (v5), read at every dial and sent in HELLO. Default 0. */
  pts?: () => number;
  engine: Engine;
  /** media: HELLO_OK's raw media base URL, unvalidated (the runtime applies the loopback policy). */
  onState(state: ConnState, node: string | null, media?: string): void;
  onProtocolError?(reason: string): void;
  connect: Connect;
  random?: () => number;
  pingMs?: number;
  deadMs?: number;
  helloTimeoutMs?: number;
  stableMs?: number;
}

export interface ChatClient {
  start(): void;
  stop(): void;
  /** Skip the backoff wait (after a wake from sleep, or a settings change). */
  reconnectNow(): void;
  send(type: FrameType, payload: unknown): boolean;
}

/** The protocol client over any `ByteSocket`; `client.ts` adds the Node TCP default. */
export function createChatClientCore(opts: ClientOptions): ChatClient {
  const { connect } = opts;
  const pingMs = opts.pingMs ?? 10_000;
  const deadMs = opts.deadMs ?? 25_000;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5_000;
  const stableMs = opts.stableMs ?? 30_000;
  let socket: ByteSocket | null = null;
  let attempt = 0;
  let recoveryEligible = false;
  let recoverUntil = 0;
  let stopped = true;
  let ready = false;
  let index = 0;
  let failures = 0;
  let dialId = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setTimeout> | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  let stableTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFrameAt = 0;

  function clearTimers() {
    for (const t of [pingTimer, helloTimer, stableTimer]) if (t) clearTimeout(t);
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = helloTimer = stableTimer = null;
  }

  function write(type: FrameType, payload: unknown): boolean {
    if (!socket || socket.destroyed) return false;
    socket.write(encodeFrame(type, payload));
    return true;
  }

  function drop(reason: string) {
    opts.onProtocolError?.(reason);
    socket?.destroy();
  }

  /** The session ended for good: no reconnect, the UI shows the login form. */
  function signOut() {
    stopped = true;
    dialId++;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const s = socket;
    socket = null;
    ready = false;
    clearTimers();
    if (s) {
      opts.engine.onDisconnected();
      s.destroy();
    }
    opts.onState('signedOut', null);
  }

  /** A connect that never reached HELLO_OK: try the next server at once; only a whole pass of failures waits. */
  function failedConnect() {
    index = (index + 1) % opts.servers.length;
    if (++failures < opts.servers.length) {
      retryTimer = setTimeout(dial, 0);
      return;
    }
    failures = 0;
    const cap = performance.now() < recoverUntil ? 2_000 : undefined;
    retryTimer = setTimeout(dial, backoffDelay(attempt++, opts.random, cap));
  }

  function dial() {
    retryTimer = null;
    if (stopped) return;
    opts.onState('connecting', null);
    const id = ++dialId;
    opts.getToken().then(
      (token) => {
        if (!stopped && id === dialId) open(token);
      },
      (err: unknown) => {
        if (stopped || id !== dialId) return;
        if ((err as { code?: string } | null)?.code === 'session_ended') signOut();
        else {
          opts.onState('offline', null);
          failedConnect();
        }
      },
    );
  }

  function open(token: string) {
    const target = opts.servers[index]!;
    const s = connect(target.port, target.host);
    socket = s;
    ready = false;
    const decoder = new FrameDecoder();

    s.on('connect', () => {
      lastFrameAt = Date.now();
      write(FrameType.Hello, { v: PROTOCOL_VERSION, user: opts.user, device: opts.device, token, pts: opts.pts?.() ?? 0 });
      helloTimer = setTimeout(() => drop('hello timeout'), helloTimeoutMs);
    });

    s.on('data', (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        drop((err as Error).message);
        return;
      }
      // Only a whole frame counts as life: a server trickling one it never finishes must still time out.
      if (frames.length > 0) lastFrameAt = Date.now();
      for (const frame of frames) {
        if (socket !== s) return;
        const parsed = parseInbound(frame.type, frame.payload);
        if (parsed === 'invalid') {
          drop(`invalid payload for frame type ${frame.type}`);
          return;
        }
        if (frame.type === FrameType.Pong) continue;
        if (parsed?.[0] === FrameType.Error) {
          const code = parsed[1].code;
          if (code === 'unauthenticated' || code === 'session_revoked') {
            signOut();
            return;
          }
          if (code === 'token_expired') {
            // The access token ran out under a live socket: swap it, on the same server, without a wait.
            socket = null;
            ready = false;
            clearTimers();
            opts.engine.onDisconnected();
            s.destroy();
            opts.onState('offline', null);
            retryTimer = setTimeout(dial, 0);
            return;
          }
        }
        if (parsed?.[0] === FrameType.HelloOK) {
          failures = 0;
          if (ready) {
            drop('second HELLO_OK');
            return;
          }
          if (helloTimer) clearTimeout(helloTimer);
          helloTimer = null;
          ready = true;
          opts.onState('syncing', parsed[1].node, parsed[1].media);
          stableTimer = setTimeout(() => {
            attempt = 0;
            recoveryEligible = true;
          }, stableMs);
          pingTimer = setInterval(() => {
            if (Date.now() - lastFrameAt > deadMs) drop('no frames from server');
            else write(FrameType.Ping, {});
          }, pingMs);
          const { server_ts: serverTs, last_client_msg_id: lastClientMsgId } = parsed[1];
          opts.engine.onConnected({ serverTs, ...(lastClientMsgId !== undefined && { lastClientMsgId }) });
          continue;
        }
        // The CS registers the session before it queues HELLO_OK, so a push (MSG_BATCH, SYNC_NEEDED) can overtake
        // it; the getDifference after HELLO_OK refills anything ignored here.
        if (!ready && (frame.type === FrameType.MsgBatch || frame.type === FrameType.SyncNeeded)) continue;
        if (!ready) {
          // Anything else before HELLO_OK (e.g. ERROR bad_request) means this session never started.
          drop(`frame type ${frame.type} before HELLO_OK`);
          return;
        }
        if (parsed) opts.engine.handle(...parsed);
      }
    });

    s.on('error', () => undefined);
    s.on('close', () => {
      if (socket !== s) return;
      socket = null;
      if (recoveryEligible) {
        recoverUntil = performance.now() + 30_000;
        recoveryEligible = false;
      }
      const wasReady = ready;
      ready = false;
      clearTimers();
      opts.engine.onDisconnected();
      opts.onState('offline', null);
      if (stopped) return;
      if (!wasReady) {
        failedConnect();
        return;
      }
      // A recent healthy session gets a short, jittered recovery window; a long outage
      // returns to the normal cap instead of probing an unavailable server forever.
      const cap = performance.now() < recoverUntil ? 2_000 : undefined;
      retryTimer = setTimeout(dial, backoffDelay(attempt++, opts.random, cap));
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      failures = 0;
      recoveryEligible = false;
      recoverUntil = 0;
      index = startIndex(opts.device, opts.servers.length);
      dial();
    },
    stop() {
      stopped = true;
      dialId++;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      socket?.destroy();
    },
    reconnectNow() {
      if (stopped) return;
      attempt = 0;
      if (retryTimer) {
        clearTimeout(retryTimer);
        dial();
      } else {
        // A socket that survived a sleep may be half-open; replace it rather than trust it.
        socket?.destroy();
      }
    },
    send: write,
  };
}

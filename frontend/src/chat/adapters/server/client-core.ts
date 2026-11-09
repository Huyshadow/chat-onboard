import { backoffDelay } from '@chat/application/backoff';
import type { Engine } from './engine';
import { encodeFrame, FrameDecoder, FrameType } from './frame';
import { parseInbound, PROTOCOL_VERSION } from './protocol';
import type { ByteSocket, Connect } from './socket';

export type ConnState = 'offline' | 'connecting' | 'syncing' | 'online';

export interface ClientOptions {
  host: string;
  port: number;
  user: string;
  device: string;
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

  function dial() {
    retryTimer = null;
    if (stopped) return;
    opts.onState('connecting', null);
    const s = connect(opts.port, opts.host);
    socket = s;
    ready = false;
    const decoder = new FrameDecoder();

    s.on('connect', () => {
      lastFrameAt = Date.now();
      write(FrameType.Hello, { v: PROTOCOL_VERSION, user: opts.user, device: opts.device });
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
        if (parsed?.[0] === FrameType.HelloOK) {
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
          opts.engine.onConnected();
          continue;
        }
        // The CS registers the session before it queues HELLO_OK, so a DELIVER can overtake it; SYNC
        // after HELLO_OK refills anything ignored here.
        if (!ready && frame.type === FrameType.Deliver) continue;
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
      ready = false;
      clearTimers();
      opts.engine.onDisconnected();
      opts.onState('offline', null);
      if (!stopped) {
        // A recent healthy session gets a short, jittered recovery window; a long outage
        // returns to the normal cap instead of probing an unavailable server forever.
        const cap = performance.now() < recoverUntil ? 2_000 : undefined;
        retryTimer = setTimeout(dial, backoffDelay(attempt++, opts.random, cap));
      }
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      recoveryEligible = false;
      recoverUntil = 0;
      dial();
    },
    stop() {
      stopped = true;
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

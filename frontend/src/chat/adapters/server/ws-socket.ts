import type { ByteSocket, Connect } from './socket';

const OPEN = 1;

/** Browser `ByteSocket` over a WebSocket to the bridge relay. The relay owns the targets: the server the client
 * wants goes along as `?server=host:port` and is honoured only if it is one the bridge was configured with. */
export function wsConnect(relayUrl: string, WebSocketImpl: typeof WebSocket = WebSocket): Connect {
  return (port, host): ByteSocket => {
    const target = new URL(relayUrl);
    target.searchParams.set('server', `${host.includes(':') ? `[${host}]` : host}:${port}`);
    const ws = new WebSocketImpl(target.href);
    ws.binaryType = 'arraybuffer';
    let destroyed = false;
    ws.addEventListener('close', () => { destroyed = true; });
    function on(event: 'connect' | 'close', cb: () => void): void;
    function on(event: 'data', cb: (bytes: Uint8Array) => void): void;
    function on(event: 'error', cb: (err: unknown) => void): void;
    function on(event: string, cb: (arg: never) => void): void {
      if (event === 'connect') ws.addEventListener('open', () => (cb as () => void)());
      else if (event === 'close') ws.addEventListener('close', () => (cb as () => void)());
      else if (event === 'error') ws.addEventListener('error', (e) => (cb as (err: unknown) => void)(e));
      else ws.addEventListener('message', (e) => (cb as (bytes: Uint8Array) => void)(new Uint8Array((e as MessageEvent<ArrayBuffer>).data)));
    }
    return {
      write(bytes) {
        // A WebSocket throws if sent to before it opens; the client only writes after `connect`, so drop rather than throw.
        if (destroyed || ws.readyState !== OPEN) return;
        ws.send(bytes);
      },
      destroy() {
        destroyed = true;
        ws.close();
      },
      get destroyed() { return destroyed; },
      on,
    };
  };
}

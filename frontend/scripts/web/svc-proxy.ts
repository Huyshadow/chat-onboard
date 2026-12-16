import http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { compressorFor } from './compress';

// Request and response headers that never cross: hop-by-hop ones, and every browser credential (no cookie goes up, none comes back).
const DROPPED = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'host', 'cookie', 'set-cookie', 'origin', 'referer']);

const pass = (headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name, value]) => value !== undefined && !DROPPED.has(name)));

/** The desktop app over a tunnel: `/svc/auth/*` → the account service, `/svc/core/*` → core's HTTP (media, difference,
 * reacts). A plain pass-through: both check the Bearer device token themselves, and the bridge adds no identity of its own. */
export function createSvcProxy(targets: { auth: string; core: string }) {
  return (req: http.IncomingMessage, res: http.ServerResponse, target: URL): boolean => {
    const match = /^\/svc\/(auth|core)(\/.*)$/.exec(target.pathname);
    if (!match) return false;
    const base = new URL(targets[match[1] as 'auth' | 'core']);
    const up = http.request(
      { host: base.hostname, port: base.port, method: req.method, path: `${base.pathname.replace(/\/$/, '')}${match[2]}${target.search}`, headers: pass(req.headers) },
      (reply) => {
        const headers = pass(reply.headers);
        // A react part (JSON or SVG) is compressed on its way through the tunnel; the rest passes as it came.
        const compress = compressorFor(req, reply.statusCode ?? 502, reply.headers['content-type'], reply.headers['content-encoding']);
        if (compress) {
          delete headers['content-length'];
          headers['content-encoding'] = compress.encoding;
          headers.vary = 'Accept-Encoding';
        }
        res.writeHead(reply.statusCode ?? 502, headers);
        if (compress) void pipeline(reply, compress.stream, res).catch(() => { res.destroy(); });
        else reply.pipe(res);
      },
    );
    up.on('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
    req.pipe(up);
    return true;
  };
}

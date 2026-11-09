import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** The account service's wire for the desktop e2e specs: one password for every account, no state beyond a counter.
 * The fake chat server does not check tokens, so these only have to be well formed. */
export async function fakeAuth(password: string) {
  let issued = 0;
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      const reply = (status: number, json?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? undefined : JSON.stringify(json));
      };
      const tokens = (id: string) => ({
        access_token: `access-${++issued}`,
        access_expires_in: 3_600,
        refresh_token: `refresh-${id}-${issued}`,
        session_expires_in: 86_400,
        user: { id, display_name: id },
      });
      if (req.url === '/auth/login') {
        if (typeof body.login !== 'string' || body.password !== password) return reply(401, { error: 'invalid_credentials' });
        return reply(200, tokens(body.login));
      }
      if (req.url === '/auth/refresh') {
        const match = /^refresh-(.+)-\d+$/.exec(typeof body.refresh_token === 'string' ? body.refresh_token : '');
        return match ? reply(200, tokens(match[1]!)) : reply(401, { error: 'session_ended' });
      }
      if (req.url === '/auth/logout') return reply(204);
      return reply(404, { error: 'bad_request' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

import { describe, expect, it } from 'vitest';
import { registerAppProtocol } from '../../src/main/adapters/security/app-protocol';

describe('app:// protocol', () => {
  it('serves the bundled ThorVG wasm as application/wasm (streaming compile needs it)', async () => {
    let handler: ((request: Request) => Promise<Response>) | null = null;
    registerAppProtocol({
      protocol: { handle: (_scheme: string, h: (request: Request) => Promise<Response>) => { handler = h; } } as never,
      fetchFile: async () => new Response(new Uint8Array([0, 97, 115, 109])),
      isFile: async () => true,
      rootDir: '/app',
      csp: "script-src 'self' 'wasm-unsafe-eval'",
      log: { warn: () => undefined } as never,
    });
    const res = await handler!(new Request('app://deskflow/assets/dotlottie-player-abc.wasm'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/wasm');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

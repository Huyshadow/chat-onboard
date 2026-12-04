import { describe, expect, it } from 'vitest';
import { buildCsp } from '../../src/main/adapters/security/csp';

const directives = (csp: string) => new Map(csp.split('; ').map((d) => [d.split(' ')[0]!, d.slice(d.indexOf(' ') + 1)]));

describe('buildCsp', () => {
  it("prod: script-src 'self' 'wasm-unsafe-eval', everything else unchanged", () => {
    expect(buildCsp({})).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self'",
        "img-src 'self' media: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self'",
        "frame-src 'none'",
        'media-src media:',
        "manifest-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "require-trusted-types-for 'script'",
        'trusted-types deskflow-worker',
      ].join('; '),
    );
  });

  it('dev: wasm allowed next to the inline preamble; no Trusted Types; blob: only for images, no CDN anywhere', () => {
    const csp = buildCsp({ devServerUrl: 'http://localhost:5173/' });
    const d = directives(csp);
    expect(d.get('script-src')).toBe("'self' 'wasm-unsafe-eval' 'unsafe-inline'");
    expect(d.get('connect-src')).toBe("'self' ws://localhost:5173");
    expect(d.get('worker-src')).toBe("'self'");
    expect(d.has('trusted-types')).toBe(false);
    // blob: draws a picked file (img-src); a blob: worker or script stays refused.
    expect(csp.split('; ').filter((x) => x.includes('blob:'))).toEqual(["img-src 'self' media: blob:"]);
    expect(csp).not.toMatch(/jsdelivr|unpkg|'unsafe-eval'/);
  });

  it('observing (the test harness) adds only the collector origin to connect-src; unset, the prod policy is unchanged', () => {
    expect(directives(buildCsp({ observeOrigin: 'http://127.0.0.1:7090' })).get('connect-src')).toBe("'self' http://127.0.0.1:7090");
    expect(buildCsp({ observeOrigin: undefined })).toBe(buildCsp({}));
    expect(buildCsp({ observeOrigin: 'http://127.0.0.1:7090' }).replace(' http://127.0.0.1:7090', '')).toBe(buildCsp({}));
  });
});

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CustomScheme, Protocol } from 'electron';
import { isInside } from '@platform/paths';
import type { Logger } from '@platform/logger';
import { APP_HOST, APP_SCHEME, originOf } from './origins';

export const APP_SCHEME_PRIVILEGES: CustomScheme = {
  scheme: APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true },
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  // The reaction animation worker's ThorVG build; WebAssembly.instantiateStreaming refuses any other type.
  '.wasm': 'application/wasm',
};

export function resolveAppAsset(rootDir: string, requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;

  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (path.isAbsolute(relative)) return null;

  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, relative);
  if (!isInside(root, resolved)) return null;
  return resolved;
}

export interface AppProtocolDeps {
  protocol: Pick<Protocol, 'handle'>;
  fetchFile(fileUrl: string): Promise<Response>;
  isFile(filePath: string): Promise<boolean>;
  rootDir: string;
  csp: string;
  log: Logger;
}

export function registerAppProtocol(deps: AppProtocolDeps): void {
  deps.protocol.handle(APP_SCHEME, async (request) => {
    const file = resolveAppAsset(deps.rootDir, request.url);
    if (!file) {
      deps.log.warn('security.app_protocol_rejected', { target: originOf(request.url) ?? 'non-origin-url' });
      return notFound();
    }
    let upstream: Response;
    try {
      if (!(await deps.isFile(file))) return notFound();
      upstream = await deps.fetchFile(pathToFileURL(file).toString());
    } catch {
      return notFound();
    }
    if (!upstream.ok) return notFound();

    const headers = new Headers(upstream.headers);
    headers.set('Content-Security-Policy', deps.csp);
    headers.set('X-Content-Type-Options', 'nosniff');
    const known = MIME[path.extname(file).toLowerCase()];
    if (known) headers.set('Content-Type', known);
    else if (!headers.has('content-type')) headers.set('Content-Type', 'application/octet-stream');
    return new Response(upstream.body, { status: upstream.status, headers });
  });
}

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

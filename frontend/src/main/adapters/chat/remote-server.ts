import { readFile, rm, writeFile } from 'node:fs/promises';

/** A remote server is reached through its web bridge on one origin (a Cloudflare tunnel, say): the chat servers over
 * the /relay WebSocket, the account service and core's HTTP through /svc (scripts/web/svc-proxy.ts). */
export function remoteEndpoints(origin: string): { relay: string; auth: string; core: string } {
  return { relay: `${origin.replace(/^http/, 'ws')}/relay`, auth: `${origin}/svc/auth`, core: `${origin}/svc/core` };
}

/** What the login form's Server field holds → the origin to use, or null for this Mac's own servers (an empty field).
 * A bare host means https. Anything that is not an http(s) origin is refused (undefined). */
export function parseServerField(raw: string): string | null | undefined {
  const text = raw.trim();
  if (text === '') return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** The saved choice, one origin per file; a missing or unreadable file is this Mac. */
export async function readServerChoice(file: string): Promise<string | null> {
  const text = await readFile(file, 'utf8').catch(() => '');
  return parseServerField(text) ?? null;
}

export async function saveServerChoice(file: string, origin: string | null): Promise<void> {
  if (origin === null) await rm(file, { force: true });
  else await writeFile(file, `${origin}\n`, { mode: 0o600 });
}

// The media service trusts the X-Chat-User header, so like the chat socket it is only safe on this
// machine. Addresses only, never a name: "localhost" would go through the resolver.
const BASE = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/;

// The desktop app through a remote server's web bridge (CHAT_REMOTE_URL): core's HTTP is the bridge's /svc/core there,
// which only takes the Bearer device token, so any address HELLO_OK advertises (the server's own loopback) maps to it.
let remoteBase: string | null = null;
export function useRemoteMediaBase(base: string | null): void {
  remoteBase = base;
}

/** HELLO_OK.media → a base URL we will send identity headers to, or null (media off, chat unaffected). */
export function mediaBaseUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (remoteBase !== null) return remoteBase;
  const match = BASE.exec(raw);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535 || match[2]!.startsWith('0')) return null;
  return `http://${match[1]}:${port}`;
}

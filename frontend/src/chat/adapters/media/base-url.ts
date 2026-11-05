// The media service trusts the X-Zalo-User header, so like the chat socket it is only safe on this
// machine. Addresses only, never a name: "localhost" would go through the resolver.
const BASE = /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/;

/** HELLO_OK.media → a base URL we will send identity headers to, or null (media off, chat unaffected). */
export function mediaBaseUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const match = BASE.exec(raw);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535 || match[2]!.startsWith('0')) return null;
  return `http://${match[1]}:${port}`;
}

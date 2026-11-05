export const APP_SCHEME = 'app';
export const APP_HOST = 'deskflow';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

// URL.origin is the string "null" for non-special schemes such as app://, so build it from protocol + host.
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (!parsed.host || parsed.protocol === 'file:') return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function trustedOrigins(devServerUrl: string | undefined): string[] {
  const dev = devServerUrl ? originOf(devServerUrl) : null;
  return dev ? [APP_ORIGIN, dev] : [APP_ORIGIN];
}

export function isTrustedUrl(url: string, origins: readonly string[]): boolean {
  const origin = originOf(url);
  return origin !== null && origins.includes(origin);
}

import type { Logger } from '../../../platform/logger';

export const EXTERNAL_URL_MAX_LENGTH = 2_048;

// The hosts the app itself links to. Anything else a page asks to open is a compromised page
// sending the user to a phishing site in their real browser, where our chrome no longer frames it.
export const EXTERNAL_HOSTS: ReadonlySet<string> = new Set(['www.electronjs.org']);

// The OS hands these to whatever is registered for the scheme: file: runs apps, smb: leaks NTLM
// hashes on Windows, ms-msdt: was Follina. https: is the only scheme a browser is guaranteed to own.
export function isSafeExternalUrl(url: string): boolean {
  if (url.length > EXTERNAL_URL_MAX_LENGTH || /[\s\u0000-\u001f\u007f]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      EXTERNAL_HOSTS.has(parsed.hostname) &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

export async function openExternalSafely(
  url: string,
  open: (url: string) => Promise<void>,
  log: Logger,
): Promise<boolean> {
  if (!isSafeExternalUrl(url)) {
    log.warn('security.open_external_refused');
    return false;
  }
  try {
    await open(url);
    return true;
  } catch (err) {
    log.error('security.open_external_failed', { err });
    return false;
  }
}

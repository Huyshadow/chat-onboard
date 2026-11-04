/** The one Trusted Types policy the page may create; the CSP names it and nothing else. */
export const WORKER_POLICY_NAME = 'deskflow-worker';

/**
 * The worker policy's whole rule: the URL resolves to exactly the bundled worker, on the page's own
 * origin. A policy that returned its input would satisfy the browser and protect nothing.
 */
export function isAllowedWorkerUrl(input: string, allowed: string, base: string): boolean {
  try {
    const want = new URL(allowed, base);
    const got = new URL(input, base);
    return got.origin === new URL(base).origin && got.href === want.href;
  } catch {
    return false;
  }
}

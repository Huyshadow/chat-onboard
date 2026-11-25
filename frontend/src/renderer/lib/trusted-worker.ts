import { isAllowedWorkerUrl, WORKER_POLICY_NAME } from '@shared/trusted-types';

// TypeScript's DOM lib does not declare Trusted Types yet; this is the slice we use.
interface ScriptUrlPolicy {
  createScriptURL(input: string): unknown;
}
export interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL(input: string): string }): ScriptUrlPolicy;
}

/**
 * Returns what `new Worker()` must be given for `allowed`. The policy is created once (the CSP names it
 * without 'allow-duplicates', so a second createPolicy would throw); it accepts exactly the URLs that were
 * passed to this factory (the search worker, the reaction animation worker, ...) and refuses every other URL.
 */
export function createWorkerUrlFactory(tt: TrustedTypesLike | undefined, base: string) {
  let policy: ScriptUrlPolicy | null = null;
  const known = new Set<string>();
  return (allowed: string): string => {
    // No Trusted Types (dev under Vite, or a test runner): nothing enforces the sink, a string is fine.
    if (!tt) return allowed;
    known.add(allowed);
    policy ??= tt.createPolicy(WORKER_POLICY_NAME, {
      createScriptURL: (input) => {
        for (const url of known) if (isAllowedWorkerUrl(input, url, base)) return input;
        throw new TypeError('worker URL not allowed');
      },
    });
    // A TrustedScriptURL; the Worker constructor's DOM typing only knows string | URL.
    return policy.createScriptURL(allowed) as string;
  };
}

export const trustedWorkerUrl = createWorkerUrlFactory(
  (globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes,
  globalThis.location?.href ?? 'app://deskflow/',
);

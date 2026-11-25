import { describe, expect, it, vi } from 'vitest';
import { createWorkerUrlFactory, type TrustedTypesLike } from '../../src/renderer/lib/trusted-worker';
import { WORKER_POLICY_NAME } from '../../src/shared/trusted-types';

const BASE = 'app://deskflow/index.html';

/** A fake `trustedTypes`: keeps the policy's rule so a test can call it the way the browser would. */
function fakeTrustedTypes() {
  const rules: { createScriptURL(input: string): string }[] = [];
  const tt: TrustedTypesLike = {
    createPolicy: vi.fn((name: string, rule: { createScriptURL(input: string): string }) => {
      if (rules.length > 0) throw new TypeError(`policy ${name} already exists`);
      rules.push(rule);
      return { createScriptURL: (input: string) => ({ trusted: rule.createScriptURL(input) }) };
    }),
  };
  return { tt, rule: () => rules[0]! };
}

describe('createWorkerUrlFactory', () => {
  it('returns the plain URL when Trusted Types is absent', () => {
    expect(createWorkerUrlFactory(undefined, BASE)('/assets/a.js')).toBe('/assets/a.js');
  });

  it('allows a second bundled worker URL', () => {
    const { tt, rule } = fakeTrustedTypes();
    const trusted = createWorkerUrlFactory(tt, BASE);

    expect(trusted('/assets/search.worker-1.js')).toEqual({ trusted: '/assets/search.worker-1.js' });
    expect(trusted('/assets/reaction-lottie.worker-2.js')).toEqual({ trusted: '/assets/reaction-lottie.worker-2.js' });
    expect(tt.createPolicy).toHaveBeenCalledTimes(1);
    expect(tt.createPolicy).toHaveBeenCalledWith(WORKER_POLICY_NAME, expect.anything());

    // Every URL the factory was given still passes; nothing else does.
    expect(rule().createScriptURL('/assets/search.worker-1.js')).toBe('/assets/search.worker-1.js');
    expect(() => rule().createScriptURL('/assets/evil.js')).toThrow(TypeError);
    expect(() => rule().createScriptURL('https://cdn.example.com/assets/search.worker-1.js')).toThrow(TypeError);
  });

  it('still refuses a URL on another origin when it is passed to the factory', () => {
    const { tt } = fakeTrustedTypes();
    const trusted = createWorkerUrlFactory(tt, BASE);
    expect(() => trusted('https://cdn.example.com/w.js')).toThrow(TypeError);
  });
});

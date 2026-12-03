import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCsp } from '../../../src/main/adapters/security/csp';
import { observeFromEnv } from '../../../src/shared/observe/event';
import { observeOriginOf } from '../../../src/shared/observe/sink';

// A packaged build with CHAT_OBSERVE / CHAT_OBSERVE_URL in its environment must not widen the CSP, start the sampler or post events.

const env = { CHAT_OBSERVE: '1', CHAT_OBSERVE_URL: 'http://127.0.0.1:7091', OKR_RUN_ID: 'run-9' };

const electron = vi.hoisted(() => ({ packaged: false }));
vi.mock('electron', () => ({
  app: {
    get isPackaged() { return electron.packaged; },
    getVersion: () => '1.0.0',
    getAppMetrics: () => [],
  },
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the CSP', () => {
  it('names the collector only when observing is on in an unpackaged build', () => {
    const csp = (packaged: boolean) => buildCsp({ observeOrigin: observeOriginOf(observeFromEnv(env, packaged)) });
    expect(csp(false)).toContain('http://127.0.0.1:7091');
    expect(csp(true)).not.toContain('127.0.0.1');
    expect(csp(true)).toBe(buildCsp({}));
  });
});

describe('composeObserve', () => {
  const run = async (packaged: boolean) => {
    electron.packaged = packaged;
    vi.stubEnv('CHAT_OBSERVE', '1');
    vi.stubEnv('CHAT_OBSERVE_URL', 'http://127.0.0.1:7091');
    const fetched = vi.fn(async () => new Response('', { status: 204 }));
    vi.stubGlobal('fetch', fetched);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const { composeObserve } = await import('../../../src/main/compose/observe');
    const on = composeObserve({ log: log as never, device: () => 'phone' });
    on.dispose();
    return { log, fetched };
  };

  it('starts the sampler when the build is not packaged', async () => {
    const { log } = await run(false);
    expect(log.info).toHaveBeenCalledWith('observe.main_perf_started', expect.anything());
  });

  it('starts nothing and posts nothing when the build is packaged', async () => {
    const { log, fetched } = await run(true);
    expect(log.info).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });
});

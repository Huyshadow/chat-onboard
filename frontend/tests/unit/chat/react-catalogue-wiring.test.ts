import { describe, expect, it, vi } from 'vitest';
import type { ReactRecord } from '../../../src/shared/domain/chat-domain';
import type { ReactCatalogue } from '../../../src/chat/application/reactions/react-catalogue';
import type { Engine } from '../../../src/chat/adapters/server/engine';
import { wireReactCatalogue } from '../../../src/chat/react-catalogue';

const quiet = { warn: () => undefined };

function fakeCatalogue(): ReactCatalogue & { need: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => undefined),
    sync: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    stop: vi.fn(),
    online: vi.fn(),
    need: vi.fn((_key: string) => undefined),
    want: vi.fn(),
    prefetch: vi.fn(),
    onReady: () => () => undefined,
    rows: (): ReactRecord[] => [],
    settled: async () => undefined,
  };
}

describe('the react catalogue on the connection (spec §6.5)', () => {
  it('syncs over HTTP on every connect and reads the stored catalogue once at the start', () => {
    const catalogue = fakeCatalogue();
    const engine = { onConnected: vi.fn(), handle: vi.fn() } as unknown as Engine;
    const own = engine.onConnected;
    wireReactCatalogue({ catalogue, log: quiet }).attach(engine);
    expect(catalogue.load).toHaveBeenCalledTimes(1);
    engine.onConnected({} as never);
    engine.onConnected({} as never);
    expect(catalogue.sync).toHaveBeenCalledTimes(2);
    expect(own).toHaveBeenCalledTimes(2);
  });
});

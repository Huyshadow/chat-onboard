import { describe, expect, it, vi } from 'vitest';
import type { ReactRecord } from '../../../src/shared/domain/chat-domain';
import type { ReactCatalogue } from '../../../src/chat/application/react-catalogue';
import type { Update } from '../../../src/chat/application/inbound-queue';
import type { Engine } from '../../../src/chat/adapters/server/engine';
import { wireReactCatalogue } from '../../../src/chat/react-catalogue';

const quiet = { warn: () => undefined };

function fakeCatalogue(): ReactCatalogue & { need: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => undefined),
    sync: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    need: vi.fn((_key: string) => undefined),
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

  it('asks about every react key a page of updates shows (react updates and message updates with reactions)', () => {
    const catalogue = fakeCatalogue();
    const wiring = wireReactCatalogue({ catalogue, log: quiet });
    wiring.updates([
      { kind: 'react', convId: 7, react: { serverId: 1, rev: 3, rows: [{ userId: 'alice', reactKey: 'custom-x', count: 2 }] } },
      { kind: 'message', convId: 7, message: { serverId: 2, reactionRev: 1, reactions: [{ userId: 'carol', reactKey: 'like', count: 1 }] } },
      { kind: 'message', convId: 7, message: { serverId: 3 } },
    ] as unknown as Update[]);
    expect(catalogue.need.mock.calls.map(([k]) => k)).toEqual(['custom-x', 'like']);
  });

  it('asks about every react key of a history page', () => {
    const catalogue = fakeCatalogue();
    wireReactCatalogue({ catalogue, log: quiet }).rows([
      { reactions: [{ userId: 'alice', reactKey: 'custom-y', count: 1 }] }, {},
    ]);
    expect(catalogue.need.mock.calls.map(([k]) => k)).toEqual(['custom-y']);
  });
});

import { describe, expect, it } from 'vitest';
import { createPortBroker, type HostEndpoint } from '../../../src/main/adapters/ports/port-broker';
import { createLogger } from '../../../src/platform/logger';
import { EVENTS } from '../../../src/shared/ipc/channel-names';

function fixture() {
  const received: { event: string; payload: unknown }[] = [];
  const attached: { host: string; role: string; peer: number }[] = [];
  const listeners = new Map<string, (up: boolean) => void>();
  let session: string | null = 'alice@localhost:7001@device-a';
  let trusted = true;
  let destroyed = false;
  const endpoint = (host: string): HostEndpoint => ({
    attachPort: (_port, role, _id, peer) => { attached.push({ host, role, peer }); return true; },
    onLink: (listener) => { listeners.set(host, listener); return () => {}; },
  });
  const broker = createPortBroker({
    hosts: { db: endpoint('db'), chat: endpoint('chat') },
    newChannel: () => ({ port1: { close() {} }, port2: { close() {} } }),
    window: (id) => trusted && id === 7 ? { isDestroyed: () => destroyed, postMessage: (event, payload) => { received.push({ event, payload }); } } : null,
    dalSession: () => session,
    log: createLogger([]), newId: () => '99999999-0000-4000-8000-000000000001',
  });
  return { broker, received, attached, link: (host: string, up: boolean) => listeners.get(host)!(up),
    session: (value: string | null) => { session = value; }, untrust: () => { trusted = false; }, destroy: () => { destroyed = true; } };
}
describe('direct DAL broker', () => {
  it('gives a trusted renderer a direct DB window capability bound to its current identity', () => {
    const f = fixture();
    expect(f.broker.openWindowLink('dalPort', 7)).toBe(true);
    expect(f.attached).toEqual([{ host: 'db', role: 'window', peer: 7 }]);
    expect(f.received).toEqual([{ event: EVENTS.dalPort, payload: { portId: '99999999-0000-4000-8000-000000000001', session: 'alice@localhost:7001@device-a' } }]);
  });
  it('refuses an obsolete target while session is null and reattaches the current identity after DB restart', () => {
    const f = fixture(); f.session(null);
    expect(f.broker.openWindowLink('dalPort', 7)).toBe(false);
    expect(f.attached).toEqual([]);
    f.link('db', false); f.session('bob@localhost:7001@device-b'); f.link('db', true);
    expect(f.attached).toEqual([{ host: 'db', role: 'window', peer: 7 }]);
    expect(f.received.at(-1)?.payload).toMatchObject({ session: 'bob@localhost:7001@device-b' });
  });
  it.each(['untrust', 'destroy'] as const)('drops a window after %s and never delivers a fresh port', (action) => {
    const f = fixture(); f[action]();
    expect(f.broker.openWindowLink('dalPort', 7)).toBe(false);
    f.link('db', true); f.broker.retargetDal();
    expect(f.attached).toEqual([]); expect(f.received).toEqual([]);
  });
});

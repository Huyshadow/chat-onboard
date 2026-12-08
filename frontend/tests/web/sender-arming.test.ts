import { describe, expect, it } from 'vitest';
import { createSenderArming, type ArmingStatus } from '../../src/renderer/features/chat/application/send/sender-arming';

function harness() {
  const calls: string[] = [];
  const feed = createSenderArming(
    {
      engineReady: (ready) => calls.push(`ready:${ready.last}`),
      engineGone: () => calls.push('gone'),
      sendState: (convId, pending) => calls.push(`send:${convId}=${pending}`),
    },
    { identity: (who) => calls.push(`id:${who ? `${who.user}/${who.device}` : 'none'}`), connection: (state) => calls.push(`conn:${state}`) },
  );
  return { calls, feed };
}

const status = (over: Partial<ArmingStatus> = {}): ArmingStatus => ({ state: 'online', user: 'ann', device: 'd1', ...over });
const engine = (readyId: number, last = 10) => ({ readyId, last, serverOffset: 0, unsent: [] });

describe('createSenderArming', () => {
  it('arms the sender once per ENGINE_READY and not again for the same readyId', () => {
    const { calls, feed } = harness();
    feed(status({ engine: engine(1) }));
    feed(status({ engine: engine(1) }));
    feed(status({ engine: engine(2, 20) }));
    expect(calls.filter((c) => c.startsWith('ready'))).toEqual(['ready:10', 'ready:20']);
  });

  it('disarms when the engine is gone, once', () => {
    const { calls, feed } = harness();
    feed(status({ engine: engine(1) }));
    feed(status({ engine: null }));
    feed(status());
    expect(calls.filter((c) => c === 'gone')).toHaveLength(1);
  });

  it('tells each chat its unsent count and zeroes a chat that left the list', () => {
    const { calls, feed } = harness();
    feed(status({ sends: [{ convId: 1, pending: 2 }, { convId: 2, pending: 1 }] }));
    feed(status({ sends: [{ convId: 2, pending: 0 }] }));
    expect(calls.filter((c) => c.startsWith('send'))).toEqual(['send:1=2', 'send:2=1', 'send:2=0', 'send:1=0']);
  });

  it('tells the reaction lane who is signed in and whether the chat is up; signed out is nobody', () => {
    const { calls, feed } = harness();
    feed(status());
    feed(status({ state: 'signedOut' }));
    feed(status({ user: null }));
    expect(calls).toEqual(['id:ann/d1', 'conn:online', 'id:none', 'conn:signedOut', 'id:none', 'conn:online']);
  });
});

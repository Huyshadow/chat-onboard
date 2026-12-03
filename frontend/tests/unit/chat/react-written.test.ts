import { describe, expect, it } from 'vitest';
import { writtenReacts } from '../../../src/chat/react-written';
import type { ReactEvent } from '../../../src/shared/domain/chat-domain';

// Whatever the source (a pull's answer, an ACK of my own REACT), a reaction state the store took is one the window must read again.

const ok = (msgs: { msg: number; rev: number }[], applied?: { msg: number; applied: boolean }[]): ReactEvent => ({
  type: 'ack', ack: { conv: 7, ids: ['r1'], status: 'OK', msgs: msgs.map((m) => ({ ...m, counts: { heart: 1 }, mine: ['heart'] })) }, ...(applied && { applied }),
});

describe('writtenReacts', () => {
  it('a pull names the messages it applied', () => {
    expect(writtenReacts({ type: 'reactsApplied', applied: [{ conv: 1, serverId: 2, rev: 4, added: ['heart'] }, { conv: 3, serverId: 9, rev: 1, added: [] }] }))
      .toEqual([{ conv: 1, serverId: 2 }, { conv: 3, serverId: 9 }]);
  });

  it('an ACK invalidates every named message, including one already stored by a pull', () => {
    expect(writtenReacts(ok([{ msg: 2, rev: 4 }, { msg: 3, rev: 2 }], [{ msg: 2, applied: true }, { msg: 3, applied: false }]))).toEqual([{ conv: 7, serverId: 2 }, { conv: 7, serverId: 3 }]);
  });

  it('an OK ACK without a verdict also invalidates its messages', () => {
    expect(writtenReacts(ok([{ msg: 2, rev: 4 }]))).toEqual([{ conv: 7, serverId: 2 }]);
    expect(writtenReacts({ type: 'ack', ack: { conv: 7, ids: ['r1'], status: 'RETRY' } })).toEqual([]);
    expect(writtenReacts({ type: 'caughtUp' })).toEqual([]);
    expect(writtenReacts({ type: 'messageAcked', clientMsgId: 'c1', serverId: 9 })).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { writtenReacts } from '../../../src/chat/react-written';

// A reaction state the store took from a log pull is one the window must read again. An ACK writes nothing (it only names seqs), so it names nothing.

describe('writtenReacts', () => {
  it('a log pull names the messages it applied', () => {
    expect(writtenReacts({ type: 'reactsApplied', applied: [{ conv: 1, serverId: 2, rev: 4, added: ['heart'] }, { conv: 3, serverId: 9, rev: 1, added: [] }] }))
      .toEqual([{ conv: 1, serverId: 2 }, { conv: 3, serverId: 9 }]);
  });

  it('an ACK names no message to read again: it wrote nothing, the pull that brings its rows will', () => {
    expect(writtenReacts({ type: 'ack', ack: { conv: 7, ids: ['r1'], status: 'OK', seqs: [{ clientReactId: 'r1', seq: 100 }] } })).toEqual([]);
    expect(writtenReacts({ type: 'ack', ack: { conv: 7, ids: ['r1'], status: 'RETRY' } })).toEqual([]);
    expect(writtenReacts({ type: 'caughtUp' })).toEqual([]);
    expect(writtenReacts({ type: 'messageAcked', clientMsgId: 'c1', serverId: 9 })).toEqual([]);
  });
});

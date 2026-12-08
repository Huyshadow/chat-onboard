import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactObserver } from '../../../src/shared/observe/event';
import { createPageProbe } from '../../../src/renderer/observe/probe';
import type { PageProbe } from '../../../src/renderer/features/chat/ports/page-probe';

const events: { event: string; [k: string]: unknown }[] = [];
const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };

let probe: PageProbe;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); events.length = 0; probe = createPageProbe(); });
afterEach(() => { vi.useRealTimers(); });

describe('react.effect_play (probe.effectPlay)', () => {
  it('a signal play names the SIGNAL-to-play time once, and the chat, message and react', () => {
    probe.setObserver(recorder);
    probe.noteSignalAt(5, 42, 1_000_000 - 180, true);
    vi.setSystemTime(1_000_000);
    probe.effectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events).toEqual([{ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'heart', source: 'signal', ms_since_signal: 180 }]);
    // The time was spent: a second play of the same message has none to name.
    probe.effectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events[1]).toEqual({ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'heart', source: 'signal' });
  });

  it('a local play has no ms_since_signal, even when a SIGNAL for that message is noted', () => {
    probe.setObserver(recorder);
    probe.noteSignalAt(5, 42, 999_000, true);
    probe.effectPlay({ convId: 5, msgId: 42, reactKey: 'like', source: 'local' });
    expect(events).toEqual([{ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'like', source: 'local' }]);
  });

  it('a SIGNAL whose change brought no effect is not kept per message', () => {
    probe.setObserver(recorder);
    probe.noteSignalAt(5, 42, 999_000, false);
    probe.effectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events[0]).not.toHaveProperty('ms_since_signal');
  });

  it('observing off: nothing is emitted and nothing is kept', () => {
    probe.effectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'local' });
    probe.noteSignalAt(5, 42, 999_000, true);
    expect(events).toEqual([]);
    expect(probe.takeConvSignalAt(5)).toBeUndefined();
  });
});

describe('the per-chat SIGNAL time', () => {
  it('is the oldest not reported yet, is given once, and is dropped when stale', () => {
    probe.setObserver(recorder);
    probe.noteSignalAt(7, 1, 999_900, false);
    probe.noteSignalAt(7, 2, 999_950, false);
    expect(probe.takeConvSignalAt(7)).toBe(999_900);
    expect(probe.takeConvSignalAt(7)).toBeUndefined();
    probe.noteSignalAt(7, 1, 900_000, false); // 100 s ago and never asked for
    expect(probe.takeConvSignalAt(7)).toBeUndefined();
    probe.noteSignalAt(7, 1, 900_000, false);
    probe.noteSignalAt(7, 3, 999_990, false); // a fresh SIGNAL replaces a stale one
    expect(probe.takeConvSignalAt(7)).toBe(999_990);
  });
});

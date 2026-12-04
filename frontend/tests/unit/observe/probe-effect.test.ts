import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactObserver } from '../../../src/shared/observe/event';
import { noteSignalAt, pageEffectPlay, setPageProbe, takeConvSignalAt } from '../../../src/renderer/observe/probe';

const events: { event: string; [k: string]: unknown }[] = [];
const recorder: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); events.length = 0; });
afterEach(() => { setPageProbe(undefined); vi.useRealTimers(); });

describe('react.effect_play (pageEffectPlay)', () => {
  it('a signal play names the SIGNAL-to-play time once, and the chat, message and react', () => {
    setPageProbe(recorder);
    noteSignalAt(5, 42, 1_000_000 - 180, true);
    vi.setSystemTime(1_000_000);
    pageEffectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events).toEqual([{ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'heart', source: 'signal', ms_since_signal: 180 }]);
    // The time was spent: a second play of the same message has none to name.
    pageEffectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events[1]).toEqual({ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'heart', source: 'signal' });
  });

  it('a local play has no ms_since_signal, even when a SIGNAL for that message is noted', () => {
    setPageProbe(recorder);
    noteSignalAt(5, 42, 999_000, true);
    pageEffectPlay({ convId: 5, msgId: 42, reactKey: 'like', source: 'local' });
    expect(events).toEqual([{ event: 'react.effect_play', conv_id: 5, msg_id: 42, react_key: 'like', source: 'local' }]);
  });

  it('a SIGNAL whose change brought no effect is not kept per message', () => {
    setPageProbe(recorder);
    noteSignalAt(5, 42, 999_000, false);
    pageEffectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'signal' });
    expect(events[0]).not.toHaveProperty('ms_since_signal');
  });

  it('observing off: nothing is emitted and nothing is kept', () => {
    pageEffectPlay({ convId: 5, msgId: 42, reactKey: 'heart', source: 'local' });
    noteSignalAt(5, 42, 999_000, true);
    expect(events).toEqual([]);
    expect(takeConvSignalAt(5)).toBeUndefined();
  });
});

describe('the per-chat SIGNAL time', () => {
  it('is the oldest not reported yet, is given once, and is dropped when stale', () => {
    setPageProbe(recorder);
    noteSignalAt(7, 1, 999_900, false);
    noteSignalAt(7, 2, 999_950, false);
    expect(takeConvSignalAt(7)).toBe(999_900);
    expect(takeConvSignalAt(7)).toBeUndefined();
    noteSignalAt(7, 1, 900_000, false); // 100 s ago and never asked for
    expect(takeConvSignalAt(7)).toBeUndefined();
    noteSignalAt(7, 1, 900_000, false);
    noteSignalAt(7, 3, 999_990, false); // a fresh SIGNAL replaces a stale one
    expect(takeConvSignalAt(7)).toBe(999_990);
  });
});

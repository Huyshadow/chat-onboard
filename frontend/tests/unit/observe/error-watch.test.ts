import { describe, expect, it } from 'vitest';
import { watchPageErrors, ERROR_EVENTS_PER_SEC, type ErrorTarget } from '../../../src/renderer/observe/error-watch';

// window.onerror and unhandledrejection as `error` rows: the type, the component, whether a retry could help, and the hash of the stack.
// Never the message: a thrown error may carry user text.

function rig() {
  const listeners = new Map<string, (e: unknown) => void>();
  const target: ErrorTarget = {
    addEventListener: (type, fn) => void listeners.set(type, fn),
    removeEventListener: (type) => void listeners.delete(type),
  };
  const rows: { event: string; [k: string]: unknown }[] = [];
  let at = 0;
  const stop = watchPageErrors({ emit: (event, fields) => rows.push({ event, ...fields }) }, target, () => at);
  return { listeners, rows, stop, at: (ms: number) => { at = ms; } };
}
const err = (message: string, frame = 'a.js:1:1') => Object.assign(new Error(message), { stack: `Error: ${message}\n    at f (${frame})` });

describe('watchPageErrors', () => {
  it('a window error: error {type: window_error, component: renderer, retryable: false, stack_hash}', () => {
    const t = rig();
    t.listeners.get('error')!({ error: err('private text') });
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]).toMatchObject({ event: 'error', type: 'window_error', component: 'renderer', retryable: false });
    expect(t.rows[0]!.stack_hash).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(t.rows)).not.toContain('private text');
  });

  it('an unhandled rejection: type unhandled_rejection, from the reason\'s stack', () => {
    const t = rig();
    t.listeners.get('unhandledrejection')!({ reason: err('x', 'b.js:2:2') });
    t.listeners.get('error')!({ error: err('x', 'b.js:2:2') });
    expect(t.rows[0]).toMatchObject({ type: 'unhandled_rejection' });
    expect(t.rows[0]!.stack_hash).toBe(t.rows[1]!.stack_hash); // the same frames hash the same
  });

  it('an event with no usable error (a cross-origin "Script error", a string reason) still gives a row', () => {
    const t = rig();
    t.listeners.get('error')!({ message: 'Script error.' });
    t.listeners.get('unhandledrejection')!({ reason: 'a plain string with words' });
    expect(t.rows).toHaveLength(2);
    expect(JSON.stringify(t.rows)).not.toContain('words');
  });

  it('a storm is capped per second, and the next second starts fresh', () => {
    const t = rig();
    for (let i = 0; i < ERROR_EVENTS_PER_SEC + 20; i++) t.listeners.get('error')!({ error: err('loop') });
    expect(t.rows).toHaveLength(ERROR_EVENTS_PER_SEC);
    t.at(1_001);
    t.listeners.get('error')!({ error: err('loop') });
    expect(t.rows).toHaveLength(ERROR_EVENTS_PER_SEC + 1);
  });

  it('stop() removes both listeners', () => {
    const t = rig();
    t.stop();
    expect(t.listeners.size).toBe(0);
  });
});

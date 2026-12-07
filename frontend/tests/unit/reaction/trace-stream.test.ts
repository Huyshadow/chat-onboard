import { describe, expect, it } from 'vitest';
import { TraceEventStream } from '../../helpers/reaction/trace-stream';

const read = (chunks: string[]) => {
  const events: unknown[] = [];
  const s = new TraceEventStream((e) => events.push(e));
  for (const c of chunks) s.push(c);
  return events;
};

describe('a trace read one event at a time', () => {
  const events = [
    { name: 'RunTask', ph: 'X', ts: 1, dur: 2, args: { data: { frame: 'a{b}[c]' } } },
    { name: 'thread_name', ph: 'M', args: { name: 'Dedicated "Worker"\\x' } },
    { name: 'Animation', ph: 'n', ts: 9 },
  ];
  const text = JSON.stringify({ traceEvents: events, metadata: { 'trace-config': '{"x":[1]}' } });

  it('gives every event of traceEvents, in order, and nothing of the metadata', () => {
    expect(read([text])).toEqual(events);
  });

  it('gives the same events whatever the chunk boundaries (inside strings, escapes and braces)', () => {
    for (const size of [1, 2, 3, 7, 13]) {
      const chunks: string[] = [];
      for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
      expect(read(chunks)).toEqual(events);
    }
  });

  it('reads a bare top-level array too', () => {
    expect(read([JSON.stringify(events)])).toEqual(events);
  });
});

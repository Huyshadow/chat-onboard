// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import type { Document } from 'happy-dom';
import { expect, it, vi } from 'vitest';

it('joins v11 ACKs by op id and scopes paint to the tap conversation', () => {
  vi.useFakeTimers();
  const page = (globalThis as typeof globalThis & { document: Document }).document;
  const stream = { onmessage: (_message: { data: string }) => {} };
  vi.stubGlobal('EventSource', class { constructor() { return stream; } });
  try {
    const html = readFileSync('scripts/observe/live.html', 'utf8');
    page.body.innerHTML = html.slice(html.indexOf('<body>') + '<body>'.length, html.lastIndexOf('</body>'));
    new Function(page.querySelector('script')!.textContent!)();
    const started = Date.now();
    function emit(event: string, fields: Record<string, unknown>) {
      stream.onmessage({ data: JSON.stringify({ event, run_id: 'test', conv_id: 1, ts_server: started, ...fields }) });
    }
    emit('react.tap', { op_id: 'a', msg_id: 1, device_id: 'sender' });
    emit('react.tap', { op_id: 'b', msg_id: 1, device_id: 'sender' });
    emit('react.acked', { op_ids: ['a', 'b'], seqs: [['b', 12], ['a', 11]], revs: [[1, 12], [1, 11]] });
    emit('react.signal_recv', { conv_id: 2, msg_id: 1, seq: 20, rev: 20, device_id: 'other-chat' });
    vi.advanceTimersByTime(7_000);

    const ledger = page.querySelector('#ledger')!;
    const values = [...ledger.querySelectorAll('.lc b')].map((el) => el.textContent);
    expect(values.slice(0, 5)).toEqual(['2', '2', '0', '0', '0']);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    page.body.replaceChildren();
  }
});

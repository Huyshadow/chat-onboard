import { describe, expect, it } from 'vitest';
import { createPageSubmission, MAX_PENDING_PER_CHAT, type PageMessage } from '../../src/renderer/features/chat/application/send/message-submission';

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(opts: { now?: number; answer?: (m: PageMessage<never>) => Promise<string> } = {}) {
  const dispatched: PageMessage<never>[] = [];
  const refused: unknown[] = [];
  const page = createPageSubmission<string>({
    now: () => opts.now ?? 1_000,
    dispatch: (m) => { dispatched.push(m); return opts.answer ? opts.answer(m) : Promise.resolve('ok'); },
    sendRefused: (e) => refused.push(e),
  });
  return { page, dispatched, refused };
}

describe('Page submission (clientMsgId minted in the Page)', () => {
  it('id = max(server now, last + 1) (offset from ENGINE_READY)', async () => {
    const t = setup({ now: 1_000 });
    t.page.engineReady({ last: 0, serverOffset: 500, unsent: [] });
    t.page.submit({ convId: 1, body: 'a' });
    // Server now (1 000 + 500) is above last + 1.
    expect(t.dispatched.map((m) => m.clientMsgId)).toEqual(['1500']);
    const u = setup({ now: 1_000 });
    u.page.engineReady({ last: 9_000, serverOffset: 500, unsent: [] });
    u.page.submit({ convId: 1, body: 'a' });
    u.page.submit({ convId: 1, body: 'b' });
    expect(u.dispatched.map((m) => [m.clientMsgId, m.ts])).toEqual([['9001', 9001], ['9002', 9002]]);
  });

  it('no id before ENGINE_READY; held msgs get ids after last, in order', async () => {
    const t = setup({ now: 1_000 });
    const a = t.page.submit({ convId: 1, body: 'a' });
    const b = t.page.submit({ convId: 2, body: 'b' });
    expect(a.ok && b.ok).toBe(true);
    expect(t.page.armed).toBe(false);
    expect(t.dispatched).toEqual([]);
    expect(t.page.pending(1)).toBe(1);
    t.page.engineReady({ last: 7_000, serverOffset: 0, unsent: [{ clientMsgId: '7000', convId: 1, status: 'pending' }] });
    expect(t.dispatched.map((m) => [m.convId, m.body, m.clientMsgId, m.held])).toEqual([[1, 'a', '7001', true], [2, 'b', '7002', true]]);
    if (!a.ok) throw new Error('refused');
    await expect(a.done).resolves.toMatchObject({ message: { clientMsgId: '7001' }, result: 'ok' });
    // Typed after ENGINE_READY: not held.
    t.page.submit({ convId: 1, body: 'c' });
    expect(t.dispatched.at(-1)).toMatchObject({ clientMsgId: '7003', held: false });
  });

  it('IPC retry reuses the id', async () => {
    let fail = true;
    const t = setup({ answer: () => (fail ? Promise.reject(new Error('timeout')) : Promise.resolve('ok')) });
    t.page.engineReady({ last: 0, serverOffset: 0, unsent: [] });
    const r = t.page.submit({ convId: 1, body: 'a' });
    if (!r.ok) throw new Error('refused');
    const failed = await r.done.catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    fail = false;
    const first = t.dispatched[0]!;
    await expect(t.page.resend(first)).resolves.toBe('ok');
    expect(t.dispatched.map((m) => m.clientMsgId)).toEqual([first.clientMsgId, first.clientMsgId]);
    expect(t.dispatched[1]).toEqual(first);
  });

  it('50th pending → refused, composer keeps text', async () => {
    const t = setup();
    // 48 unsent rows come back from the engine, 2 more are held before it is ready: 50 pending in chat 1.
    t.page.sendState(1, 0);
    for (let i = 0; i < 2; i++) expect(t.page.submit({ convId: 1, body: `h${i}` }).ok).toBe(true);
    t.page.engineReady({ last: 0, serverOffset: 0, unsent: Array.from({ length: 48 }, (_, i) => ({ clientMsgId: String(i + 1), convId: 1, status: 'pending' })) });
    await flush();
    t.page.sendState(1, 50);
    const before = t.dispatched.length;
    expect(t.page.pending(1)).toBe(MAX_PENDING_PER_CHAT);
    expect(t.page.submit({ convId: 1, body: 'one too many' })).toEqual({ ok: false, reason: 'too_fast' });
    // Refused before minting: nothing handed over, the event tells the UI (the text stays in the composer).
    expect(t.dispatched).toHaveLength(before);
    expect(t.refused).toEqual([{ convId: 1, reason: 'too_fast' }]);
    // Another chat is not limited by this one.
    expect(t.page.submit({ convId: 2, body: 'ok' }).ok).toBe(true);
    // Failed rows do not count.
    t.page.sendState(1, 49);
    expect(t.page.submit({ convId: 1, body: 'now it fits' }).ok).toBe(true);
  });

  it('an engine restart never hands out an id twice', () => {
    const t = setup({ now: 1_000 });
    t.page.engineReady({ last: 5_000, serverOffset: 0, unsent: [] });
    t.page.submit({ convId: 1, body: 'a' });
    t.page.engineGone();
    t.page.submit({ convId: 1, body: 'b' });
    expect(t.dispatched).toHaveLength(1);
    // The new engine's DB never saw 5001 (lost before its save): the Page still knows it.
    t.page.engineReady({ last: 5_000, serverOffset: 0, unsent: [] });
    expect(t.dispatched.map((m) => m.clientMsgId)).toEqual(['5001', '5002']);
  });
});

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowserThread } from '../../src/renderer/web/thread/BrowserThread';
import type { ChatViewMessage, ChatViewSnapshot } from '../../src/shared/domain/chat-view';

// Counts each row's renders and mounts, keyed by seq, around the real MessageRow.
const rowsSeen = vi.hoisted(() => ({ renders: new Map<number, number>(), mounts: new Map<number, number>() }));
vi.mock('../../src/renderer/features/chat/presentation/thread/messages/MessageRow', async (orig) => {
  const React = await import('react');
  const mod = await orig<typeof import('../../src/renderer/features/chat/presentation/thread/messages/MessageRow')>();
  type Props = Parameters<typeof mod.MessageRow>[0];
  const Inner = (mod.MessageRow as unknown as { type: (p: Props) => React.ReactNode }).type;
  const Counted = React.memo(function Counted(p: Props) {
    const seq = p.message.seq ?? -1;
    rowsSeen.renders.set(seq, (rowsSeen.renders.get(seq) ?? 0) + 1);
    React.useEffect(() => { rowsSeen.mounts.set(seq, (rowsSeen.mounts.get(seq) ?? 0) + 1); }, [seq]);
    return Inner(p);
  });
  return { ...mod, MessageRow: Counted };
});

afterEach(cleanup);

const message = (seq: number, hearts: number): ChatViewMessage => ({
  key: `s-${seq}`, convId: 2, seq, sender: 'alice', body: 'hi', ts: 1_700_000_000_000, state: 'sent', attachment: null,
  ...(hearts > 0 && { reacts: { rows: [{ userId: 'bob', reactKey: 'heart', count: hearts }], pending: false, failed: false } }),
});
// Every snapshot crosses postMessage from the chat Worker: a structured clone, so every object in it is new.
const snapshot = (heartsOn5: number): ChatViewSnapshot => structuredClone({
  state: 'online', user: 'bob', server: 's', node: 'n', conversations: [2],
  messages: Array.from({ length: 10 }, (_, i) => message(i + 1, i === 4 ? heartsOn5 : 0)),
});
const controls = { draft: '', setDraft: () => undefined, act: async () => true, send: async () => undefined, sendFile: async () => undefined };
const thread = (s: ChatViewSnapshot) => (
  <BrowserThread snapshot={s} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
    busy={false} progress={new Map()} controls={controls} onBack={() => undefined} />
);

it('a react on one message re-renders that row only; no row remounts', () => {
  const { rerender } = render(thread(snapshot(0)));
  rowsSeen.renders.clear();
  rowsSeen.mounts.clear();
  act(() => rerender(thread(snapshot(1))));
  expect([...rowsSeen.renders]).toEqual([[5, 1]]);
  act(() => rerender(thread(snapshot(1))));
  expect([...rowsSeen.renders]).toEqual([[5, 1]]);
  expect(rowsSeen.mounts.size).toBe(0);
});

it('web "Load older": the top of the list asks for older rows, as on the desktop', async () => {
  let seen: IntersectionObserverCallback = () => undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback) { seen = cb; }
    observe() {}
    disconnect() {}
  });
  const load = vi.fn(async () => undefined);
  const withOlder = (has: boolean) => (
    <BrowserThread snapshot={snapshot(0)} selected={2} conversation={{ title: null, kind: 'group', memberCount: 3, presence: undefined }}
      busy={false} progress={new Map()} controls={controls} onBack={() => undefined} older={{ has, load }} />
  );
  const view = render(withOlder(true));
  act(() => view.getByRole('button', { name: 'Load older messages' }).click());
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => seen([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver));
  expect(load).toHaveBeenCalledTimes(2);
  view.rerender(withOlder(false));
  expect(view.queryByRole('button', { name: 'Load older messages' })).toBeNull();
  vi.unstubAllGlobals();
});

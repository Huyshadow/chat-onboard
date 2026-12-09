import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useChatListObserve } from '../../src/renderer/features/chat/presentation/conversations/useChatListObserve';
import { createPageProbe } from '../../src/renderer/observe/probe';
import { PageProbeContext } from '../../src/renderer/features/chat/presentation/shared/page-probe-context';
import type { PageProbe } from '../../src/renderer/features/chat/ports/page-probe';
import type { RailRow } from '../../src/renderer/features/chat/presentation/conversations/rail-rows';
import type { ReactObserver } from '../../src/shared/observe/event';

// The hook ConversationRail calls with the rows it draws: with a page probe it emits chat_list.update when a chat's reaction line changes,
// with none it does nothing at all.
const events: { event: string; [k: string]: unknown }[] = [];
const observer: ReactObserver = { emit: (event, fields) => events.push({ event, ...fields }) };
let probe: PageProbe;
beforeEach(() => { probe = createPageProbe(); });
afterEach(() => { cleanup(); events.length = 0; });

const row = (over: Partial<RailRow> = {}): RailRow => ({ convId: 1, title: 'x', kind: 'group', peer: null, preview: 'hi', lastTs: 100, unread: 0, ...over });
function Hook({ rows }: { rows: RailRow[] | null }) { useChatListObserve(rows); return null; }
const Probe = ({ rows }: { rows: RailRow[] | null }) => <PageProbeContext.Provider value={probe}><Hook rows={rows} /></PageProbeContext.Provider>;

describe('useChatListObserve', () => {
  it('emits when the line appears, not when the same list is drawn again', () => {
    probe.setObserver(observer);
    const view = render(<Probe rows={[row()]} />);
    view.rerender(<Probe rows={[row()]} />); // a new array with nothing changed
    expect(events).toEqual([]);
    probe.noteSignalAt(1, 9, Date.now() - 250, false);
    view.rerender(<Probe rows={[row({ lastReact: { at: 500, by: 'alice', emoji: 'heart' } })]} />);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'chat_list.update', conv_id: 1, reason: 'react', has_react_line: true });
    expect(events[0]!.ms_since_signal).toBeGreaterThanOrEqual(250);
    view.rerender(<Probe rows={[row({ lastReact: { at: 500, by: 'alice', emoji: 'heart' } })]} />);
    expect(events).toHaveLength(1);
  });

  it('observing off: nothing is emitted', () => {
    const view = render(<Probe rows={[row()]} />);
    view.rerender(<Probe rows={[row({ lastReact: { at: 500, by: 'alice', emoji: 'heart' } })]} />);
    expect(events).toEqual([]);
  });
});

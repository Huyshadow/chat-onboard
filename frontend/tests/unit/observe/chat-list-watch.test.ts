import { describe, expect, it } from 'vitest';
import { createChatListWatch, type ChatListUpdate, type ListRow } from '../../../src/renderer/features/chat/presentation/conversations/chat-list-watch';

const react = (at: number, by = 'alice', emoji = 'heart') => ({ at, by, emoji });

function watch(signals: Record<number, number> = {}, now = 10_000) {
  const out: ChatListUpdate[] = [];
  const w = createChatListWatch((u) => out.push(u), (conv) => signals[conv], () => now);
  return { out, update: (rows: ListRow[] | null) => w.update(rows) };
}

describe('chat_list.update', () => {
  it('the first load emits only for a chat that already shows the line (reason load)', () => {
    const { out, update } = watch();
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }, { convId: 2, lastTs: 100 }, { convId: 3, lastTs: 900, lastReact: react(500) }]);
    expect(out).toEqual([{ conv_id: 1, reason: 'load', has_react_line: true }]);
  });

  it('a new reaction raises the line (reason react); nothing changed, nothing emitted', () => {
    const { out, update } = watch();
    update([{ convId: 1, lastTs: 100 }]);
    expect(out).toEqual([]);
    update([{ convId: 1, lastTs: 100 }]); // the same list again (a title reloaded)
    expect(out).toEqual([]);
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }]);
    expect(out).toEqual([{ conv_id: 1, reason: 'react', has_react_line: true }]);
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }]);
    expect(out).toHaveLength(1);
  });

  it('a newer reaction on a chat that already shows one is a change; a message newer than the line hides it (reason message)', () => {
    const { out, update } = watch();
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }]);
    update([{ convId: 1, lastTs: 100, lastReact: react(600, 'bob', 'like') }]);
    expect(out.at(-1)).toEqual({ conv_id: 1, reason: 'react', has_react_line: true });
    update([{ convId: 1, lastTs: 700, lastReact: react(600, 'bob', 'like') }]);
    expect(out.at(-1)).toEqual({ conv_id: 1, reason: 'message', has_react_line: false });
    expect(out).toHaveLength(3);
  });

  it('a reaction that went away (the line hidden with no newer message) is a react change', () => {
    const { out, update } = watch();
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }]);
    update([{ convId: 1, lastTs: 100 }]);
    expect(out.at(-1)).toEqual({ conv_id: 1, reason: 'react', has_react_line: false });
  });

  it('a react change after a known SIGNAL says how long it took; a message change does not', () => {
    const { out, update } = watch({ 1: 9_400 }, 10_000);
    update([{ convId: 1, lastTs: 100 }]);
    update([{ convId: 1, lastTs: 100, lastReact: react(500) }]);
    expect(out.at(-1)).toEqual({ conv_id: 1, reason: 'react', has_react_line: true, ms_since_signal: 600 });
    update([{ convId: 1, lastTs: 900, lastReact: react(500) }]);
    expect(out.at(-1)).not.toHaveProperty('ms_since_signal');
  });

  it('a list that has not loaded is ignored, and an event names no user, emoji or text', () => {
    const { out, update } = watch();
    update(null);
    update([{ convId: 1, lastTs: 100, lastReact: react(500, 'alice-secret', 'heart') }]);
    expect(out).toHaveLength(1);
    expect(JSON.stringify(out)).not.toMatch(/alice|heart/);
  });
});

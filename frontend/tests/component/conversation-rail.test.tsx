import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationRail, type ConversationRailProps } from '../../src/renderer/features/chat/presentation/components/ConversationRail';
import { knownFromLoaded, mergeRows, type RailRow } from '../../src/renderer/features/chat/presentation/utils/rail-rows';
import { listTime } from '../../src/renderer/features/chat/presentation/utils/model';

afterEach(cleanup);

const row = (convId: number, over: Partial<RailRow> = {}): RailRow => ({ convId, title: null, kind: 'group', peer: null, preview: null, lastTs: null, unread: 0, ...over });

function props(over: Partial<ConversationRailProps> = {}): ConversationRailProps {
  return {
    rows: [],
    selected: null,
    onSelect: () => undefined,
    onNew: () => undefined,
    creating: false,
    search: { query: '', onQuery: () => undefined, hits: null, emptyText: 'No match.' },
    ...over,
  };
}

const nav = () => within(screen.getByRole('navigation', { name: 'Conversations' }));

const tab = (name: string) => screen.getByRole('tab', { name });
const rowTitles = () => nav().queryAllByRole('listitem').map((li) => li.querySelector('.chat-conv-title')?.textContent);

describe('ConversationRail', () => {
  it('renders titled rows with preview, time and unread', () => {
    const ts = Date.now();
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran', kind: 'direct', preview: 'see you', lastTs: ts, unread: 2 }), row(2)], selected: 1 })} />);
    const items = nav().getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('Bob Tran')).toBeTruthy();
    expect(within(items[0]!).getByText('see you')).toBeTruthy();
    expect(within(items[0]!).getByText(listTime(ts))).toBeTruthy();
    expect(within(items[0]!).getByText('2').className).toBe('chat-unread');
    expect(within(items[0]!).getByText('2 unread').className).toBe('sr-only');
    expect(items[0]!.dataset).toMatchObject({ kind: 'direct', unread: 'true' });
    expect(within(items[0]!).getByRole('button').getAttribute('aria-current')).toBe('true');
    expect(within(items[1]!).getByText('Conversation 2')).toBeTruthy();
    expect(items[1]!.dataset).toMatchObject({ kind: 'group', unread: 'false' });
    expect(within(items[1]!).getByRole('button').getAttribute('aria-current')).toBeNull();
  });

  it('shows the loading state for null rows and "No conversations yet" for an empty list', () => {
    const { rerender } = render(<ConversationRail {...props({ rows: null })} />);
    expect(screen.getByText('Loading conversations…')).toBeTruthy();
    rerender(<ConversationRail {...props({ rows: [] })} />);
    expect(screen.queryByText('Loading conversations…')).toBeNull();
    expect(screen.getByText('No conversations yet')).toBeTruthy();
  });

  it('hides the search box when search is null', () => {
    const { rerender } = render(<ConversationRail {...props()} />);
    expect(screen.getByRole('searchbox', { name: 'Search messages' })).toBeTruthy();
    rerender(<ConversationRail {...props({ search: null })} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('reports what is typed in the search box', () => {
    const onQuery = vi.fn();
    render(<ConversationRail {...props({ search: { query: '', onQuery, hits: null, emptyText: 'x' } })} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search messages' }), { target: { value: 'hello' } });
    expect(onQuery).toHaveBeenCalledWith('hello');
  });

  it('shows hits instead of rows when hits is set, and emptyText when it is empty', () => {
    const hit = { convId: 3, seq: 8, sender: 'bob', body: 'x'.repeat(200), ts: 1 };
    const { rerender } = render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran' })], search: { query: 'x', onQuery: () => undefined, hits: [hit], emptyText: 'No match.' } })} />);
    expect(nav().queryByText('Bob Tran')).toBeNull();
    expect(nav().getByText('#3 · bob')).toBeTruthy();
    expect(nav().getByText('x'.repeat(120))).toBeTruthy();
    rerender(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran' })], search: { query: 'x', onQuery: () => undefined, hits: [], emptyText: 'No match.' } })} />);
    expect(nav().getByText('No match.')).toBeTruthy();
    expect(nav().queryByText('Bob Tran')).toBeNull();
  });

  it('selecting a hit or row calls onSelect', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<ConversationRail {...props({ rows: [row(4, { title: 'Hike' })], onSelect })} />);
    fireEvent.click(nav().getByRole('button', { name: /Hike/ }));
    expect(onSelect).toHaveBeenLastCalledWith(4);
    rerender(<ConversationRail {...props({ onSelect, search: { query: 'q', onQuery: () => undefined, hits: [{ convId: 9, seq: 1, sender: 'bob', body: 'found it', ts: 1 }], emptyText: '' } })} />);
    fireEvent.click(nav().getByRole('button', { name: /found it/ }));
    expect(onSelect).toHaveBeenLastCalledWith(9);
  });

  it('New chat has aria-expanded from creating, and calls onNew', () => {
    const onNew = vi.fn();
    const { rerender } = render(<ConversationRail {...props({ onNew })} />);
    const button = screen.getByRole('button', { name: 'New chat' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(button);
    expect(onNew).toHaveBeenCalledTimes(1);
    rerender(<ConversationRail {...props({ creating: true })} />);
    expect(screen.getByRole('button', { name: 'New chat' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('draws the Filter conversations tablist with All selected first', () => {
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob' })] })} />);
    const list = screen.getByRole('tablist', { name: 'Filter conversations' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['All', 'Unread', 'Groups']);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    // Real buttons in the tab order: Tab reaches each, Enter and Space activate them as clicks.
    for (const t of tabs) {
      expect(t.tagName).toBe('BUTTON');
      expect((t as HTMLButtonElement).type).toBe('button');
      expect(t.tabIndex).toBeGreaterThanOrEqual(0);
      expect(t.hasAttribute('aria-controls')).toBe(false);
    }
  });

  it('Unread lists only rows with unread messages and Groups only group chats; All lists everything', () => {
    const rows = [
      row(1, { title: 'Bob', kind: 'direct', unread: 2 }),
      row(2, { title: 'Hike', kind: 'group' }),
      row(3, { title: 'Dev', kind: 'group', unread: 1 }),
      row(4, { title: 'Cy', kind: 'direct' }),
    ];
    render(<ConversationRail {...props({ rows })} />);
    expect(rowTitles()).toEqual(['Bob', 'Hike', 'Dev', 'Cy']);
    fireEvent.click(tab('Unread'));
    expect(tab('Unread').getAttribute('aria-selected')).toBe('true');
    expect(tab('All').getAttribute('aria-selected')).toBe('false');
    expect(rowTitles()).toEqual(['Bob', 'Dev']);
    fireEvent.click(tab('Groups'));
    expect(rowTitles()).toEqual(['Hike', 'Dev']);
    for (const li of nav().getAllByRole('listitem')) expect(li.dataset.kind).toBe('group');
    fireEvent.click(tab('All'));
    expect(rowTitles()).toEqual(['Bob', 'Hike', 'Dev', 'Cy']);
  });

  it('keeps the chosen tab when the rows change', () => {
    const { rerender } = render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob', unread: 1 }), row(2, { title: 'Cy' })] })} />);
    fireEvent.click(tab('Unread'));
    rerender(<ConversationRail {...props({ rows: [row(1, { title: 'Bob', unread: 1 }), row(2, { title: 'Cy', unread: 3 })] })} />);
    expect(tab('Unread').getAttribute('aria-selected')).toBe('true');
    expect(rowTitles()).toEqual(['Bob', 'Cy']);
  });

  it('caps the badge at 99+ and still names the real count for a screen reader', () => {
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob', unread: 150 }), row(2, { title: 'Cy', unread: 99 })] })} />);
    const [first, second] = nav().getAllByRole('listitem');
    expect(within(first!).getByText('99+').className).toBe('chat-unread');
    expect(within(first!).getByText('150 unread')).toBeTruthy();
    expect(within(second!).getByText('99').className).toBe('chat-unread');
    expect(within(first!).getByRole('button').textContent).toContain('150 unread');
  });

  it('with no conversations at all, says so and offers Start a chat', () => {
    const onNew = vi.fn();
    render(<ConversationRail {...props({ rows: [], onNew })} />);
    expect(screen.getByText('No conversations yet')).toBeTruthy();
    fireEvent.click(nav().getByRole('button', { name: 'Start a chat' }));
    expect(onNew).toHaveBeenCalledTimes(1);
    fireEvent.click(tab('Unread'));
    expect(screen.getByText('No conversations yet')).toBeTruthy();
  });

  it('draws no Start a chat button while loading or when rows exist', () => {
    const { rerender } = render(<ConversationRail {...props({ rows: null })} />);
    expect(screen.queryByRole('button', { name: 'Start a chat' })).toBeNull();
    rerender(<ConversationRail {...props({ rows: [row(1, { title: 'Bob' })] })} />);
    expect(screen.queryByRole('button', { name: 'Start a chat' })).toBeNull();
  });

  it('says "No unread conversations" and "No groups yet" when a tab has no match', () => {
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob', kind: 'direct' })] })} />);
    fireEvent.click(tab('Unread'));
    expect(screen.getByText('No unread conversations')).toBeTruthy();
    expect(screen.getByText('You are all caught up.')).toBeTruthy();
    expect(screen.queryByText('No conversations yet')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start a chat' })).toBeNull();
    fireEvent.click(tab('Groups'));
    expect(screen.getByText('No groups yet')).toBeTruthy();
    expect(screen.getByText('Start a chat with two or more people to make a group.')).toBeTruthy();
    expect(nav().queryAllByRole('listitem').some((li) => li.querySelector('.chat-conv-title'))).toBe(false);
  });

  it('search hits replace the list on every tab', () => {
    const search = { query: 'x', onQuery: () => undefined, hits: [{ convId: 3, seq: 8, sender: 'bob', body: 'found it', ts: 1 }], emptyText: 'No match.' };
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob', unread: 1 })], search })} />);
    for (const name of ['All', 'Unread', 'Groups']) {
      fireEvent.click(tab(name));
      expect(nav().getByText('found it')).toBeTruthy();
      expect(nav().queryByText('Bob')).toBeNull();
    }
  });

  it('keeps a 60-character unbroken title on the truncating element with its full text', () => {
    const long = 'W'.repeat(60);
    render(<ConversationRail {...props({ rows: [row(1, { title: long })] })} />);
    const title = nav().getByText(long);
    expect(title.className).toBe('chat-conv-title');
    expect(title.textContent).toBe(long);
  });

  it('draws a whole emoji or a non-Latin first letter as the avatar, never half a pair', () => {
    render(<ConversationRail {...props({ rows: [row(1, { title: '😀 Party' }), row(2, { title: 'học tiếng' }), row(3, { title: '日本語' })] })} />);
    const initials = nav().getAllByRole('listitem').map((li) => li.querySelector('.chat-avatar')?.textContent);
    expect(initials).toEqual(['😀', 'H', '日']);
  });

  it('the New chat button stays a labelled icon button', () => {
    render(<ConversationRail {...props()} />);
    expect(screen.getByRole('button', { name: 'New chat' }).querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  });

  it('shows the reaction badge (my messages with a reaction not read yet) beside, not instead of, the unread count', () => {
    render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran', unread: 2, reactUnread: 3 }), row(2, { reactUnread: 1 }), row(3)] })} />);
    const items = nav().getAllByRole('listitem');
    expect(within(items[0]!).getByTestId('react-badge').textContent).toBe('3');
    expect(within(items[0]!).getByText('3 unread reactions').className).toBe('sr-only');
    expect(within(items[0]!).getByText('2').className).toBe('chat-unread');
    expect(within(items[1]!).getByText('1 unread reaction').className).toBe('sr-only');
    expect(within(items[2]!).queryByTestId('react-badge')).toBeNull();
  });

  it('shows the newer of the last message time and the newest reacted_at on my messages, with a reaction line when the reaction is newer', () => {
    const msgAt = Date.parse('2026-12-02T09:00:00Z');
    const reactAt = Date.parse('2026-12-02T10:30:00Z');
    render(<ConversationRail {...props({ rows: [
      row(1, { title: 'Bob Tran', preview: 'see you', lastTs: msgAt, lastReact: { at: reactAt, by: 'alice', emoji: 'heart' } }),
      row(2, { title: 'Team', preview: 'standup?', lastTs: reactAt, lastReact: { at: msgAt, by: 'carol', emoji: 'wow' } }),
      row(3, { title: 'Quiet', lastTs: null, lastReact: { at: reactAt, by: 'dave', emoji: 'like' } }),
    ] })} />);
    const items = nav().getAllByRole('listitem');
    // The reaction came after the last message: its time, and a line that says who reacted instead of the message preview.
    expect(within(items[0]!).getByText(listTime(reactAt))).toBeTruthy();
    expect(within(items[0]!).getByTestId('react-line').textContent).toBe('alice reacted to your message');
    expect(within(items[0]!).queryByText('see you')).toBeNull();
    // The message is newer: its time and its preview, no reaction line.
    expect(within(items[1]!).getByText(listTime(reactAt))).toBeTruthy();
    expect(within(items[1]!).getByText('standup?')).toBeTruthy();
    expect(within(items[1]!).queryByTestId('react-line')).toBeNull();
    // No message loaded yet: the reaction still gives the row a time and a line.
    expect(within(items[2]!).getByText(listTime(reactAt))).toBeTruthy();
    expect(within(items[2]!).getByTestId('react-line').textContent).toBe('dave reacted to your message');
  });

  it('a reaction to my message moves the chat up: the order is the last activity', () => {
    const t = (hour: number) => Date.parse(`2026-12-02T0${hour}:00:00Z`);
    const msg = (convId: number, ts: number) => ({ key: `s-${convId}`, convId, seq: 1, sender: 'bob', body: `m${convId}`, ts, state: 'sent' as const, attachment: null });
    const known = knownFromLoaded([1, 2], [msg(1, t(1)), msg(2, t(2))], {}, {}, { 1: { at: t(9), by: 'alice', emoji: 'heart' } });
    expect(known.map((k) => k.convId)).toEqual([1, 2]);
    expect(known[0]!.lastReact).toEqual({ at: t(9), by: 'alice', emoji: 'heart' });
    // The desktop store gives message-time order; the list moves the chat with the newer reaction up and carries it through.
    const rows = mergeRows([{ convId: 2, preview: 'm2', lastTs: t(2), unread: 0 }, { convId: 1, preview: 'm1', lastTs: t(1), unread: 0, lastReact: { at: t(9), by: 'alice', emoji: 'heart' } }], []);
    expect(rows!.map((r) => r.convId)).toEqual([1, 2]);
    expect(rows![0]!.lastReact).toEqual({ at: t(9), by: 'alice', emoji: 'heart' });
  });

  it('the badge counts my messages changed while the chat was closed, and goes when the chat is opened and pulled', () => {
    const view = render(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran', reactUnread: 2 })] })} />);
    expect(nav().getByTestId('react-badge').textContent).toBe('2');
    // Opening the chat pulls the stale messages: the store's count drops to 0 and the list is read again.
    view.rerender(<ConversationRail {...props({ rows: [row(1, { title: 'Bob Tran' })], selected: 1 })} />);
    expect(nav().queryByTestId('react-badge')).toBeNull();
  });
});

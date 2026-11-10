import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationRail, type ConversationRailProps } from '../../src/renderer/features/chat/presentation/components/ConversationRail';
import type { RailRow } from '../../src/renderer/features/chat/presentation/utils/rail-rows';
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
    expect(items[0]!.dataset).toMatchObject({ kind: 'direct', unread: 'true' });
    expect(within(items[0]!).getByRole('button').getAttribute('aria-current')).toBe('true');
    expect(within(items[1]!).getByText('Conversation 2')).toBeTruthy();
    expect(items[1]!.dataset).toMatchObject({ kind: 'group', unread: 'false' });
    expect(within(items[1]!).getByRole('button').getAttribute('aria-current')).toBeNull();
  });

  it('shows the loading state for null rows and "No conversations yet." for an empty list', () => {
    const { rerender } = render(<ConversationRail {...props({ rows: null })} />);
    expect(screen.getByText('Loading conversations…')).toBeTruthy();
    rerender(<ConversationRail {...props({ rows: [] })} />);
    expect(screen.queryByText('Loading conversations…')).toBeNull();
    expect(screen.getByText('No conversations yet.')).toBeTruthy();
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
});

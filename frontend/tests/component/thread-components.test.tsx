import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerView } from '../../src/renderer/features/chat/presentation/components/thread/ComposerView';
import { MessageList } from '../../src/renderer/features/chat/presentation/components/thread/MessageList';
import { ThreadHeader } from '../../src/renderer/features/chat/presentation/components/thread/ThreadHeader';
import type { ThreadMessage } from '../../src/renderer/features/chat/presentation/utils/thread-message';

afterEach(cleanup);

const failedMine: ThreadMessage = { key: 'k1', clientMsgId: 'k1', mine: true, sender: 'bob', body: 'hi', ts: 0, state: 'failed', attachment: null };
const theirs = (key: string, over: Partial<ThreadMessage> = {}): ThreadMessage => ({
  key, clientMsgId: null, mine: false, sender: 'alice', body: key, ts: 0, state: 'sent', attachment: null, ...over,
});

describe('MessageList', () => {
  it('disables tap to retry while busy and has no Discard without a discard action', () => {
    render(<MessageList messages={[failedMine]} actions={{ retry: vi.fn() }} showSenders busy />);
    expect((screen.getByRole('button', { name: 'Failed · tap to retry' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });

  it('retries a failed row by its clientMsgId when not busy', () => {
    const retry = vi.fn();
    render(<MessageList messages={[failedMine]} actions={{ retry }} showSenders busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Failed · tap to retry' }));
    expect(retry).toHaveBeenCalledWith('k1');
  });

  it('draws an attachment in the row and saves it with its name and the row\'s own labels', () => {
    const save = vi.fn();
    const attachment = { mediaId: '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f', name: 'a.pdf', size: 2048, kind: 'file' as const };
    const { container } = render(
      <MessageList messages={[theirs('a', { attachment: { kind: 'media', attachment } })]} actions={{ retry: vi.fn(), save, saveLabel: 'Download' }} showSenders />,
    );
    expect(container.querySelector('[data-testid="chat-attachment"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(save).toHaveBeenCalledWith(attachment.mediaId, 'a.pdf');
  });

  it('shows the empty text only when given one', () => {
    render(<MessageList messages={[]} actions={{ retry: vi.fn() }} showSenders emptyText="No messages yet. Say hello!" />);
    expect(screen.getByText('No messages yet. Say hello!')).toBeTruthy();
    cleanup();
    render(<MessageList messages={[]} actions={{ retry: vi.fn() }} showSenders />);
    expect(screen.getByRole('log', { name: 'Messages' }).querySelectorAll('li')).toHaveLength(0);
  });

  it('renders extra before the first row', () => {
    render(<MessageList messages={[theirs('a')]} actions={{ retry: vi.fn() }} showSenders extra={<li>older</li>} />);
    const items = within(screen.getByRole('log', { name: 'Messages' })).getAllByRole('listitem');
    expect(items[0]!.textContent).toBe('older');
  });

  it('is a log named Messages whose rows carry the shared test id', () => {
    render(<MessageList messages={[theirs('a'), theirs('b')]} actions={{ retry: vi.fn() }} showSenders />);
    const log = screen.getByRole('log', { name: 'Messages' });
    expect(log.querySelectorAll('[data-testid="chat-message"]')).toHaveLength(2);
  });
});

describe('MessageList: days, runs and the bubble', () => {
  const now = Date.now();
  const yesterday = now - 86_400_000;
  const mk = (key: string, sender: string, ts: number, over: Partial<ThreadMessage> = {}): ThreadMessage => ({
    key, clientMsgId: null, mine: false, sender, body: key, ts, state: 'sent', attachment: null, ...over,
  });
  // Two days, two senders: alice runs of two then bob (yesterday), alice again (today).
  const group = [mk('a1', 'alice', yesterday), mk('a2', 'alice', yesterday + 1000), mk('b1', 'bob', yesterday + 2000), mk('a3', 'alice', now)];
  const rows = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLElement>('[data-testid="chat-message"]'));
  const shownName = (row: HTMLElement) => row.querySelector('.chat-sender:not(.sr-only)')?.textContent ?? null;

  it('puts one separator per day, labelled, inside the log', () => {
    render(<MessageList messages={group} actions={{ retry: vi.fn() }} showSenders />);
    const log = within(screen.getByRole('log', { name: 'Messages' }));
    expect(log.getAllByRole('separator')).toHaveLength(2);
    // Named, so a screen reader says which day starts here.
    expect(log.getByRole('separator', { name: 'Yesterday' })).toBeTruthy();
    expect(log.getByRole('separator', { name: 'Today' })).toBeTruthy();
  });

  it('names the sender on the first bubble of a run only, and never in a direct chat', () => {
    const { container } = render(<MessageList messages={group} actions={{ retry: vi.fn() }} showSenders />);
    expect(rows(container).map(shownName)).toEqual(['alice', null, 'bob', 'alice']);
    cleanup();
    const direct = render(<MessageList messages={group} actions={{ retry: vi.fn() }} showSenders={false} />);
    expect(rows(direct.container).map(shownName)).toEqual([null, null, null, null]);
  });

  it('marks where a run starts and ends so only its last bubble shows the avatar', () => {
    const { container } = render(<MessageList messages={group} actions={{ retry: vi.fn() }} showSenders />);
    expect(rows(container).map((r) => [r.dataset.first, r.dataset.last])).toEqual([
      ['true', 'false'],
      ['false', 'true'],
      ['true', 'true'],
      ['true', 'true'],
    ]);
  });

  it('keeps the time inside the bubble, and no status column on someone else\'s message', () => {
    const { container } = render(<MessageList messages={[mk('a1', 'alice', now)]} actions={{ retry: vi.fn() }} showSenders />);
    expect(container.querySelector('.chat-bubble time')).not.toBeNull();
    expect(container.querySelector('.chat-tick')).toBeNull();
  });

  it('Messenger: Sent, Delivered and Seen beside my last message, outside the bubble; Seen is their avatar', () => {
    const mine = [mk('b1', 'bob', now, { mine: true, seq: 1 }), mk('b2', 'bob', now, { mine: true, seq: 2 })];
    const tick = (r: { deliveredSeq: number; readSeq: number }, seenBy: string | null = 'alice') => {
      cleanup();
      const receipts = { members: [{ userId: 'alice', deliveredId: r.deliveredSeq, readId: r.readSeq, readAt: null }] };
      const { container } = render(<MessageList messages={mine} receipts={receipts} seenBy={seenBy} actions={{ retry: vi.fn() }} showSenders={false} />);
      const ticks = [...container.querySelectorAll<HTMLElement>('.chat-tick')];
      expect(ticks).toHaveLength(2); // every row of mine keeps the column, so the bubbles line up
      expect(ticks[0]!.dataset.tick).toBeUndefined();
      expect(ticks[1]!.closest('.chat-bubble')).toBeNull();
      return ticks[1]!;
    };
    expect(tick({ deliveredSeq: 1, readSeq: 1 }).dataset.receipt).toBe('Sent');
    expect(tick({ deliveredSeq: 2, readSeq: 1 }).dataset.receipt).toBe('Delivered');
    const seen = tick({ deliveredSeq: 2, readSeq: 2 });
    expect(seen.dataset.receipt).toBe('Seen');
    expect(seen.querySelector('.chat-tick-avatar')!.textContent).toBe('A');
    expect(tick({ deliveredSeq: 2, readSeq: 2 }, null).querySelector('svg')).not.toBeNull(); // a group: a person icon
  });

  it('group: Seen by 2 of 4 names them in the title, from every member\'s own read id (G12)', () => {
    cleanup();
    const mine = [mk('b60', 'bob', now, { mine: true, seq: 60 })];
    const members = [
      { userId: 'alice', deliveredId: 60, readId: 60, readAt: 10 }, { userId: 'carol', deliveredId: 60, readId: 59, readAt: 9 },
      { userId: 'dave', deliveredId: 60, readId: 60, readAt: 11 }, { userId: 'erin', deliveredId: 58, readId: 0, readAt: null },
    ];
    const { container } = render(<MessageList messages={mine} receipts={{ members }} seenBy={null} actions={{ retry: vi.fn() }} showSenders />);
    const tick = container.querySelector<HTMLElement>('.chat-tick')!;
    expect(tick.dataset.receipt).toBe('Seen');
    expect(tick.dataset.seenCount).toBe('2');
    expect(tick.title).toBe('Seen by 2: alice, dave');
  });

  it('shows 🕒 Sending… beside each pending message of mine, outside the bubble', () => {
    const { container } = render(<MessageList messages={[mk('p', 'bob', now, { mine: true, state: 'pending', clientMsgId: 'p' })]} actions={{ retry: vi.fn() }} showSenders />);
    const tick = container.querySelector<HTMLElement>('.chat-tick')!;
    expect(tick.dataset.tick).toBe('Sending');
    expect(tick.textContent).toBe('Sending…');
    expect(container.querySelector('.chat-bubble')!.textContent).not.toContain('sending');
  });

  it('keeps Failed · tap to retry and Discard on a failed message, and tap to retry alone without a discard action', () => {
    const failed = mk('f', 'bob', now, { mine: true, state: 'failed', clientMsgId: 'f' });
    const { container } = render(<MessageList messages={[failed]} actions={{ retry: vi.fn(), discard: vi.fn() }} showSenders />);
    expect(container.textContent).toContain('Failed · tap to retry');
    expect(screen.getByRole('button', { name: 'Failed · tap to retry' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy();
    cleanup();
    const browser = render(<MessageList messages={[failed]} actions={{ retry: vi.fn() }} showSenders />);
    expect(browser.container.textContent).toContain('Failed · tap to retry');
    expect(screen.getByRole('button', { name: 'Failed · tap to retry' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });
});

describe('ThreadHeader', () => {
  const props = { convId: 4, title: 'alice', kind: 'direct' as const, memberCount: null, presence: true };

  it('has no back button without onBack', () => {
    render(<ThreadHeader {...props} />);
    expect(screen.queryByRole('button', { name: 'Back to conversations' })).toBeNull();
  });

  it('calls onBack from its back button', () => {
    const onBack = vi.fn();
    render(<ThreadHeader {...props} onBack={onBack} />);
    fireEvent.click(screen.getByRole('button', { name: 'Back to conversations' }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('describes Back with the unread count elsewhere, capped at 99+, and with nothing for 0 or none', () => {
    const back = () => screen.getByRole('button', { name: 'Back to conversations' });
    const described = () => {
      const id = back().getAttribute('aria-describedby');
      return id ? document.getElementById(id)?.textContent : null;
    };
    const { rerender, container } = render(<ThreadHeader {...props} onBack={() => {}} backUnread={3} />);
    expect(described()).toBe('3 unread');
    expect(container.querySelector('.chat-back-badge')!.textContent).toBe('3');
    rerender(<ThreadHeader {...props} onBack={() => {}} backUnread={120} />);
    expect(described()).toBe('99+ unread');
    expect(container.querySelector('.chat-back-badge')!.textContent).toBe('99+');
    rerender(<ThreadHeader {...props} onBack={() => {}} backUnread={0} />);
    expect(back().hasAttribute('aria-describedby')).toBe(false);
    expect(container.querySelector('.chat-back-badge')).toBeNull();
    rerender(<ThreadHeader {...props} onBack={() => {}} />);
    expect(back().hasAttribute('aria-describedby')).toBe(false);
    expect(container.querySelector('.chat-back-badge')).toBeNull();
  });
});

describe('ComposerView', () => {
  const base = { onDraftChange: () => {}, onSend: () => {}, busy: false };
  const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
  const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

  it('enables Send only for a draft with text', () => {
    render(<ComposerView {...base} draft="" />);
    expect(send().disabled).toBe(true);
    cleanup();
    render(<ComposerView {...base} draft="  " />);
    expect(send().disabled).toBe(true);
    cleanup();
    render(<ComposerView {...base} draft="hi" />);
    expect(send().disabled).toBe(false);
  });

  it('keeps the draft readable but not editable while busy', () => {
    render(<ComposerView {...base} draft="hi" busy />);
    expect(send().disabled).toBe(true);
    expect(box().readOnly).toBe(true);
    expect(box().disabled).toBe(false);
  });

  it('disables the textarea when sending is blocked', () => {
    render(<ComposerView {...base} draft="hi" blockedBy="x" />);
    expect(box().disabled).toBe(true);
    expect(send().disabled).toBe(true);
  });

  it('sends on Enter, not on Shift+Enter or during IME composition', () => {
    const onSend = vi.fn();
    render(<ComposerView {...base} draft="hi" onSend={onSend} />);
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledOnce();
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('sends from the Send button', () => {
    const onSend = vi.fn();
    render(<ComposerView {...base} draft="hi" onSend={onSend} />);
    fireEvent.click(send());
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('offers Attach only when given onAttach', () => {
    render(<ComposerView {...base} draft="" />);
    expect(screen.queryByRole('button', { name: 'Attach' })).toBeNull();
    cleanup();
    const onAttach = vi.fn();
    render(<ComposerView {...base} draft="" onAttach={onAttach} />);
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    expect(onAttach).toHaveBeenCalledOnce();
  });
});

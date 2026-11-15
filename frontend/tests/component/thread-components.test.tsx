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
  it('disables Retry while busy and has no Discard without a discard action', () => {
    render(<MessageList messages={[failedMine]} actions={{ retry: vi.fn() }} showSenders busy />);
    expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });

  it('retries a failed row by its clientMsgId when not busy', () => {
    const retry = vi.fn();
    render(<MessageList messages={[failedMine]} actions={{ retry }} showSenders busy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledWith('k1');
  });

  it('names an attachment it cannot draw instead of drawing it', () => {
    const { container } = render(<MessageList messages={[theirs('a', { attachment: { kind: 'elsewhere', name: 'cat.png' } })]} actions={{ retry: vi.fn() }} showSenders />);
    expect(screen.getByText('Attachment: cat.png (open in desktop)')).toBeTruthy();
    expect(container.querySelector('[data-testid="chat-attachment"]')).toBeNull();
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
});

describe('ComposerView', () => {
  const base = { onDraftChange: () => {}, onSend: () => {}, busy: false };
  const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
  const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

  it('enables Send only for a draft with text', () => {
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

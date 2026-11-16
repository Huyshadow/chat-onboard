import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, createFakeCache, desktopAccess, msg, openConversation, page, rows, signedIn, type FakeCache } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { FRAME_REACTS } from '../../src/renderer/features/chat/presentation/components/FramePicker';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

beforeEach(() => {
  fakeDesktop.reset();
  env.cache = createFakeCache();
});

afterEach(cleanup);

const HEART = FRAME_REACTS[1]!;
const chip = () => screen.queryByTestId('react-total');

// The desktop draws multi-react like the browser: the picker on a sent message, the counts the database page carries,
// and what the chat process shows now (my pending taps included) over them.
describe('multi-react on the desktop', () => {
  it('a tap on a sent message goes to the chat process; a message not sent yet has no picker', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1), msg(2, { seq: null, clientMsgId: 'c-2', mine: true, sender: 'bob', state: 'pending' })]));
    api.chat.react.mockResolvedValue(ok({ reacted: true }));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    const [sent, pending] = rows();
    expect(within(pending!).queryByRole('button', { name: 'React to message' })).toBeNull();
    fireEvent.click(within(sent!).getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: HEART.label }));
    await waitFor(() => expect(api.chat.react).toHaveBeenCalledWith({ convId: 1, seq: 1, reactId: HEART.id }));
  });

  it('shows the counts the page read, then what the chat process shows now', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }], pending: false, failed: false } })]));
    render(<ChatPanel access={desktopAccess()} />);
    await openConversation(1);
    expect(chip()?.textContent).toBe('2');
    // Another conversation's change is not this one's.
    act(() => fakeDesktop.emit('chatMessageReacts', { convId: 9, seq: 1, reacts: { rows: [{ userId: 'x', reactKey: 'like', count: 50 }], pending: false, failed: false } }));
    expect(chip()?.textContent).toBe('2');
    act(() => fakeDesktop.emit('chatMessageReacts', { convId: 1, seq: 1, reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 3 }], pending: true, failed: false } }));
    expect(chip()?.textContent).toBe('5');
    expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('pending');
    // Mine now: the picker offers to remove them, and that goes to the chat process too.
    api.chat.clearReacts.mockResolvedValue(ok({ reacted: true }));
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove my reactions' }));
    await waitFor(() => expect(api.chat.clearReacts).toHaveBeenCalledWith({ convId: 1, seq: 1 }));
  });
});

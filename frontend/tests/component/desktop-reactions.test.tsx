import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop, ok } from '../helpers/fake-desktop';
import { api, createFakeCache, msg, openConversation, page, rows, signedIn, type FakeCache } from './chat-fixtures';
import { createDesktopChatAccess } from '../../src/renderer/features/chat/adapters/desktop/desktop-chat-access';
import { pendingReactsKey } from '../../src/renderer/features/chat/application/pending-reacts';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/shell/ChatPanel';
import { FRAME_REACTS } from '../../src/renderer/features/chat/presentation/reactions/components/FramePicker';
import { renderWithReactions, setReactionConfig } from '../helpers/reaction/reaction-factory';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';

const env = vi.hoisted(() => ({ cache: null as FakeCache | null }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({
  openChatCache: () => (env.cache ? Promise.resolve(env.cache) : Promise.reject(new Error('no IndexedDB'))),
}));

beforeEach(() => {
  fakeDesktop.reset();
  env.cache = createFakeCache();
  localStorage.clear();
});

afterEach(cleanup);

const HEART = FRAME_REACTS[1]!;
const chip = () => screen.queryByTestId('react-total');
const KEY = pendingReactsKey('bob', 'electron-abc');
/** One access per test: its Page lane subscribes to the events the fake desktop emits. */
const access = () => createDesktopChatAccess(api);
/** What a pull stored for one message: its rev and the emoji that went up (an empty `added` is a clear: it never plays). */
const heartOf = (convId: number, serverId: number, rev: number, effect?: 'big') => ({
  type: 'reactsApplied' as const, applied: [{ conv: convId, serverId, rev, added: ['heart'], ...(effect && { effect }) }],
});

// The window's Page owns the lane (protocol v10). The rows show the database set, the lane adds the +1 of taps on their way,
// and a tap goes to the chat process as a REACT batch within 500 ms.
describe('multi-react on the desktop', () => {
  it('a tap shows +1 at once and goes out as one REACT batch; a message of mine that is not ACKed yet has the picker too (F7)', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1), msg(2, { seq: null, clientMsgId: '1700000000002', mine: true, sender: 'bob', state: 'pending' })]));
    api.chat.reactBatch.mockResolvedValue(ok({ sent: true }));
    renderWithReactions(<ChatPanel access={access()} />);
    await openConversation(1);
    const [sent, pending] = rows();
    expect(within(pending!).getByRole('button', { name: 'React to message' })).toBeTruthy();
    fireEvent.click(within(sent!).getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: HEART.label }));
    // At once: +1 on screen, nothing sent yet.
    expect(chip()?.textContent).toBe('1');
    expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('pending');
    expect(api.chat.reactBatch).not.toHaveBeenCalled();
    await waitFor(() => expect(api.chat.reactBatch).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    expect(api.chat.reactBatch).toHaveBeenCalledWith({ convId: 1, ops: [{ client_react_id: expect.any(String), msg: 1, op: 'add', emoji: 'heart' }] });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toHaveLength(1);
  });

  it('shows the counts the page read; my +1 stays after the ACK until the page has read its rev, then the screen is the database set', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }], pending: false, failed: false }, reactionRev: 4 })]));
    api.chat.reactBatch.mockResolvedValue(ok({ sent: true }));
    renderWithReactions(<ChatPanel access={access()} />);
    await openConversation(1);
    expect(chip()?.textContent).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: HEART.label }));
    expect(chip()?.textContent).toBe('3');
    await waitFor(() => expect(api.chat.reactBatch).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    const id = api.chat.reactBatch.mock.calls[0]![0].ops[0]!.client_react_id;
    // An ACK for ids this lane does not have in flight is not this one's.
    act(() => fakeDesktop.emit('chatReactEvent', { type: 'ack', ack: { conv: 9, ids: ['zz'], status: 'OK', seqs: [{ clientReactId: 'zz', seq: 9 }] } }));
    expect(chip()?.textContent).toBe('3');
    // The ACK names the op's log seq and carries no counts: the +1 stays until the page has read the message at that seq.
    act(() => fakeDesktop.emit('chatReactEvent', { type: 'ack', ack: { conv: 1, ids: [id], status: 'OK', seqs: [{ clientReactId: id, seq: 5 }] } }));
    expect(chip()?.textContent).toBe('3');
    // The log pull applied my row: the page reads the message at seq 5, the overlay goes, the count is the database's.
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }, { userId: 'bob', reactKey: 'heart', count: 1 }], pending: false, failed: false }, reactionRev: 5 })]));
    act(() => fakeDesktop.emit('chatChanged', { convId: 1 }));
    await waitFor(() => expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('confirmed'));
    expect(chip()?.textContent).toBe('3');
    expect(localStorage.getItem(KEY)).toBeNull();
    // Mine now: the picker offers to remove them, and that is a clear tap of the lane.
    api.chat.reactBatch.mockClear();
    // The picker stays open between taps.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove my reactions' }));
    expect(chip()?.textContent).toBe('2');
    await waitFor(() => expect(api.chat.reactBatch).toHaveBeenCalledWith({ convId: 1, ops: [{ client_react_id: expect.any(String), msg: 1, op: 'clear' }] }), { timeout: 2_000 });
  });

  it('REJECTED takes the +1 away: the screen is the database set again', async () => {
    signedIn();
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }], pending: false, failed: false }, reactionRev: 4 })]));
    api.chat.reactBatch.mockResolvedValue(ok({ sent: true }));
    renderWithReactions(<ChatPanel access={access()} />);
    await openConversation(1);
    fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
    fireEvent.click(screen.getByRole('menuitem', { name: HEART.label }));
    expect(chip()?.textContent).toBe('3');
    await waitFor(() => expect(api.chat.reactBatch).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    const id = api.chat.reactBatch.mock.calls[0]![0].ops[0]!.client_react_id;
    act(() => fakeDesktop.emit('chatReactEvent', { type: 'ack', ack: { conv: 1, ids: [id], status: 'OK', seqs: [], rejected: [{ client_react_id: id, code: 'unknown_message' }] } }));
    await waitFor(() => expect(chip()?.textContent).toBe('2'));
    expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('confirmed');
  });

  it('after a restart a kept tap is marked sending (no label) and no +1', async () => {
    signedIn();
    localStorage.setItem(KEY, JSON.stringify([{ clientReactId: 'old-1', conv: 1, serverId: 1, emoji: 'heart', op: 'add', at: Date.now() - 60_000, seq: 1 }]));
    api.chat.messages.mockResolvedValue(page([msg(1, { reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }], pending: false, failed: false }, reactionRev: 4 })]));
    api.chat.reactBatch.mockResolvedValue(ok({ sent: true }));
    renderWithReactions(<ChatPanel access={access()} />);
    await openConversation(1);
    expect(chip()?.textContent).toBe('2');
    expect(screen.queryByText(/sending/)).toBeNull();
    expect(screen.getByTestId('message-reacts').getAttribute('data-status')).toBe('sending');
    // The chat is caught up (status online): the same id goes out.
    await waitFor(() => expect(api.chat.reactBatch).toHaveBeenCalledWith({ convId: 1, ops: [{ client_react_id: 'old-1', msg: 1, op: 'add', emoji: 'heart' }] }), { timeout: 2_000 });
  });

  it('my message\'s unplayed tap is marked played through the chat process once its pill is seen', async () => {
    // Rev 5 follows rev 4 at once here; the rest between a pill's received plays has its own tests (receiver-play).
    setReactionConfig({ ...DEFAULT_REACTION_CONFIG, receiveCooldownMs: 0 });
    // Every pill is fully on screen, and the window is visible and focused.
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) { this.cb([{ target, isIntersecting: true, intersectionRatio: 1 } as unknown as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    try {
      signedIn();
      api.chat.messages.mockResolvedValue(page([
        msg(1, { mine: true, sender: 'bob', clientMsgId: '1700000000001', reacts: { rows: [{ userId: 'alice', reactKey: 'heart', count: 2 }], pending: false, failed: false }, reactionRev: 4 }),
        msg(2, { reacts: { rows: [{ userId: 'carol', reactKey: 'heart', count: 1 }], pending: false, failed: false }, reactionRev: 2 }),
      ]));
      api.chat.markReactionPlayed.mockResolvedValue(ok({ played: true }));
      renderWithReactions(<ChatPanel access={access()} />);
      await openConversation(1);
      // Someone else's message with an unplayed tap is not mine to play.
      act(() => fakeDesktop.emit('chatReactEvent', heartOf(1, 2, 2)));
      expect(api.chat.markReactionPlayed).not.toHaveBeenCalled();
      act(() => fakeDesktop.emit('chatReactEvent', heartOf(1, 1, 4, 'big')));
      await waitFor(() => expect(api.chat.markReactionPlayed).toHaveBeenCalledWith({ convId: 1, seq: 1, rev: 4 }));
      expect(api.chat.markReactionPlayed).toHaveBeenCalledTimes(1);
      // A refused mark is silent: an animation never puts up the error line.
      api.chat.markReactionPlayed.mockResolvedValue({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding', retryable: true } } as never);
      act(() => fakeDesktop.emit('chatReactEvent', heartOf(1, 1, 5)));
      await waitFor(() => expect(api.chat.markReactionPlayed).toHaveBeenCalledWith({ convId: 1, seq: 1, rev: 5 }));
      await act(async () => undefined);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      setReactionConfig(DEFAULT_REACTION_CONFIG);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

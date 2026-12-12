import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderWithReactions, setReactionConfig } from '../helpers/reaction/reaction-factory';
import { DEFAULT_REACTION_CONFIG } from '../../src/shared/reaction-config';
import { BrowserThread } from '../../src/renderer/web/thread/BrowserThread';
import type { ChatViewSnapshot } from '../../src/shared/domain/chat-view';
import { createPageReacts } from '../../src/renderer/features/chat/application/reactions/page-reacts';
import { renderSvgStill } from '../../src/renderer/lib/reaction-anim/engines/svg-still';

vi.mock('../../src/renderer/lib/reaction-anim/engines/svg-still', () => ({ renderSvgStill: vi.fn() }));
afterEach(cleanup);
// REACTION_MY_REACTS is off by default; these tests are about the tab, so they turn it on.
beforeEach(() => setReactionConfig({ ...DEFAULT_REACTION_CONFIG, myReacts: true }));
afterEach(() => setReactionConfig());

const snapshot: ChatViewSnapshot = {
  state: 'online', user: 'alice', server: 'server', node: 'server', conversations: [2],
  messages: [{ key: 's-1', convId: 2, seq: 1, sender: 'bob', body: 'Hello', ts: 1, state: 'sent', attachment: null }],
  reactUploads: [{ uploadId: 'rejected-1', name: 'Bad react', status: 'rejected', error: 'bad_format' }],
};

// v1/4: a message's react button belongs to the Page's reaction lane.
const lane = createPageReacts({ storage: null, transmit: () => undefined, schedule: () => () => undefined, now: () => 0, newId: () => 'r1' });
lane.identity({ user: 'alice', device: 'd1' });
lane.connection('online');

function thread(next: ChatViewSnapshot, act = vi.fn(async () => true)) {
  return <BrowserThread snapshot={next} selected={2} conversation={{ title: null, kind: 'group', memberCount: 2, presence: undefined }}
    busy={false} progress={new Map()} controls={{ draft: '', setDraft: () => undefined, act, send: async () => undefined, sendFile: async () => undefined }}
    onBack={() => undefined} reacts={lane} />;
}

function openMine() {
  fireEvent.click(screen.getByRole('button', { name: 'React to message' }));
  fireEvent.click(screen.getByRole('button', { name: 'More reacts' }));
  fireEvent.click(screen.getByRole('tab', { name: 'My reacts' }));
}

it('lets a signed-in browser thread submit a custom react and dismiss a rejected upload', async () => {
  const act = vi.fn(async () => true);
  renderWithReactions(thread(snapshot, act));

  openMine();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss Bad react' }));
  expect(act).toHaveBeenCalledWith({ type: 'reactDismiss', uploadId: 'rejected-1' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add custom react' }));
  const file = new File(['<svg/>'], 'wave.svg', { type: 'image/svg+xml' });
  const still = new File(['png'], 'wave.png', { type: 'image/png' });
  vi.mocked(renderSvgStill).mockResolvedValueOnce(still);
  fireEvent.change(screen.getByLabelText(/File \(SVG or Lottie JSON/), { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  await waitFor(() => expect(act).toHaveBeenCalledWith({ type: 'reactUpload', name: 'wave', file, still }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('shows the chosen file with its size and takes a file dropped on the zone', () => {
  renderWithReactions(thread(snapshot));
  openMine();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add custom react' }));
  const zone = screen.getByTestId('react-drop');
  expect(zone.textContent).toContain('Choose a file or drop it here');
  const file = new File(['<svg/>'], 'wave.svg', { type: 'image/svg+xml' });
  fireEvent.drop(zone, { dataTransfer: { files: [file] } });
  expect(screen.getByTestId('react-drop').textContent).toContain('wave.svg');
  expect(screen.getByTestId('react-drop').textContent).toContain('6 B');
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('wave');
  expect((screen.getByRole('button', { name: 'Upload' }) as HTMLButtonElement).disabled).toBe(false);
});

it('leaves an open custom react dialog behind when another account becomes current', () => {
  const { rerender } = renderWithReactions(thread(snapshot));
  openMine();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add custom react' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  rerender(thread({ ...snapshot, user: 'carol', reactUploads: [] }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

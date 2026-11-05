import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { memo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDesktop } from '../helpers/fake-desktop';
import { api, composer, flush, msg, ONLINE, openConversation, page, range, signedIn, desktopAccess } from './chat-fixtures';
import { ChatPanel } from '../../src/renderer/features/chat/presentation/components/ChatPanel';
import { rowKey } from '../../src/renderer/features/chat/presentation/utils/model';
import type { ChatBodyProps } from '../../src/renderer/features/chat/presentation/components/ChatBody';
import type { MessageRowProps } from '../../src/renderer/features/chat/presentation/components/MessageRow';

const renders = vi.hoisted(() => ({ rows: new Map<string, number>(), body: 0 }));

vi.mock('../../src/renderer/features/chat/adapters/cache/cache-db', () => ({ openChatCache: () => Promise.reject(new Error('no IndexedDB')) }));

vi.mock('../../src/renderer/features/chat/presentation/components/MessageRow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/features/chat/presentation/components/MessageRow')>();
  const Counted = memo(function Counted(props: MessageRowProps) {
    const key = rowKey(props.message);
    renders.rows.set(key, (renders.rows.get(key) ?? 0) + 1);
    return <actual.MessageRow {...props} />;
  });
  return { ...actual, MessageRow: Counted };
});

vi.mock('../../src/renderer/features/chat/presentation/components/ChatBody', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/features/chat/presentation/components/ChatBody')>();
  function Counted(props: ChatBodyProps) {
    renders.body++;
    return <actual.ChatBody {...props} />;
  }
  return { ...actual, ChatBody: Counted };
});

const total = () => [...renders.rows.values()].reduce((a, b) => a + b, 0);
const snapshot = () => new Map(renders.rows);

beforeEach(() => {
  fakeDesktop.reset();
  renders.rows.clear();
  renders.body = 0;
});

afterEach(cleanup);

const IMAGE = { mediaId: null, name: 'a.png', size: 1_000, kind: 'image' } as const;

async function openWithUploads() {
  signedIn();
  const uploading = (id: string) => msg(0, { seq: null, clientMsgId: id, sender: 'bob', mine: true, state: 'uploading', body: '', attachment: { ...IMAGE, name: `${id}.png` } });
  api.chat.messages.mockResolvedValue(page([...range(1, 100), uploading('c1'), uploading('c2')]));
  render(<ChatPanel access={desktopAccess()} />);
  await openConversation(1);
  expect(renders.rows.size).toBe(102);
}

describe('ChatPanel render cost (P2)', () => {
  it('typing in the composer does not re-render any message row', async () => {
    await openWithUploads();
    const before = total();
    for (const text of ['h', 'he', 'hel', 'hell']) fireEvent.change(composer(), { target: { value: text } });
    expect(composer().value).toBe('hell');
    expect(total()).toBe(before);
  });

  it('an upload progress event re-renders only the row it is about', async () => {
    await openWithUploads();
    const before = snapshot();
    act(() => fakeDesktop.emit('chatUploadProgress', { clientMsgId: 'c2', done: 1, total: 4 }));
    expect(screen.getByLabelText('Uploading c2.png').getAttribute('aria-valuetext')).toBe('Uploading… 25%');
    const changed = [...renders.rows].filter(([key, n]) => before.get(key) !== n).map(([key]) => key);
    expect(changed).toEqual(['c:c2']);
  });

  it('a status event equal to the current one does not re-render the panel', async () => {
    signedIn();
    render(<ChatPanel access={desktopAccess()} />);
    await flush();
    const before = renders.body;
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE }));
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE }));
    expect(renders.body).toBe(before);
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, pending: 1 }));
    expect(screen.getByTestId('chat-status').textContent).toContain('1 unsent');
  });

  it('staying online does not re-render the rows; coming back online re-renders only rows with attachments', async () => {
    await openWithUploads();
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE }));
    const before = snapshot();
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, pending: 3 }));
    expect(total()).toBe([...before.values()].reduce((a, b) => a + b, 0));
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE, state: 'offline' }));
    act(() => fakeDesktop.emit('chatStatus', { ...ONLINE }));
    const changed = [...renders.rows].filter(([key, n]) => before.get(key) !== n).map(([key]) => key);
    expect(changed).toEqual(['c:c1', 'c:c2']);
  });
});

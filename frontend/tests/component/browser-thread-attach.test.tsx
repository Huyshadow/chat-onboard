import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebChat } from '../../src/renderer/web/WebChat';
import type { WebChatApi } from '../../src/renderer/features/chat/adapters/web/api';
import { createBrowserChatAccess } from '../../src/renderer/features/chat/adapters/web/chat-access';
import type { WebAuthApi } from '../../src/renderer/features/chat/adapters/web/auth-api';
import type { DirectoryPort } from '../../src/renderer/features/chat/application/directory-port';
import type { ChatViewMessage } from '../../src/shared/domain/chat-view';
import { MAX_UPLOAD_BYTES } from '../../src/shared/media';
import type { WebAction, WebChatSnapshot } from '../../src/shared/web-chat';

afterEach(cleanup);

const ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
const ok = <T,>(data: T) => ({ ok: true as const, data });
const fail = (code: string) => ({ ok: false as const, error: { code } });
const directory: DirectoryPort = {
  conversations: async () => ok({ items: [] }),
  searchUsers: async () => ok({ users: [], total: 0 }),
  createConversation: async () => fail('E_CHAT_UNAVAILABLE'),
  presence: async () => fail('E_CHAT_UNAVAILABLE'),
};
const auth: WebAuthApi = { session: async () => ({ user: { id: 'alice', displayName: 'Alice' }, notice: null }), login: async () => ({ id: 'alice', displayName: 'Alice' }), logout: async () => ({ notice: null }) };
const snapshotOf = (messages: ChatViewMessage[]): WebChatSnapshot => ({ state: 'online', user: 'alice', server: 'localhost:7001', node: 'cs-test', conversations: [1], messages });
const row = (over: Partial<ChatViewMessage>): ChatViewMessage => ({ key: 'k1', convId: 1, seq: 1, sender: 'bob', body: '', ts: 1, state: 'sent', attachment: null, ...over });

/** The page with a Worker stub: `progress` plays the Worker's progress posts, `actions` is what reached it. */
async function open(messages: ChatViewMessage[] = []) {
  const actions: WebAction[] = [];
  const listeners = new Set<(p: { clientMsgId: string; done: number; total: number }) => void>();
  const api: WebChatApi = {
    snapshot: async () => snapshotOf(messages),
    action: async (action) => { actions.push(action); return snapshotOf(messages); },
    newId: async () => { throw new Error('no text sends here'); },
    send: async () => { throw new Error('no text sends here'); },
    loaded: () => messages,
    onProgress: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  render(<WebChat createDirectory={() => directory} access={createBrowserChatAccess(api)} auth={auth} pollMs={20} />);
  fireEvent.click(await screen.findByRole('button', { name: /Conversation 1\b/ }));
  await screen.findByRole('log', { name: 'Messages' });
  const progress = (clientMsgId: string, done: number, total: number) => act(() => { for (const cb of listeners) cb({ clientMsgId, done, total }); });
  return { actions, progress };
}
const picker = () => document.querySelector<HTMLInputElement>('input[type="file"]')!;
const pick = (file: File) => fireEvent.change(picker(), { target: { files: [file] } });

describe('browser attachments', () => {
  it('the browser composer shows the attach button, backed by a hidden file input', async () => {
    await open();
    const attach = screen.getByRole('button', { name: 'Attach' });
    expect(picker().hidden).toBe(true);
    const click = vi.spyOn(picker(), 'click');
    fireEvent.click(attach);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('sends the picked file with the draft as its caption, clears the draft, and lets the same file be picked again', async () => {
    const { actions } = await open();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'look' } });
    const file = new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' });
    pick(file);
    await waitFor(() => expect(actions.at(-1)).toMatchObject({ type: 'sendFile', convId: 1, body: 'look', file }));
    await waitFor(() => expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe(''));
    expect(picker().value).toBe('');
  });

  it('an oversize pick is refused with "Files up to 200 MB can be sent." and posts nothing', async () => {
    const { actions } = await open();
    const big = new File([], 'big.bin');
    Object.defineProperty(big, 'size', { value: MAX_UPLOAD_BYTES + 1 });
    pick(big);
    expect((await screen.findByRole('alert')).textContent).toBe('Files up to 200 MB can be sent.');
    expect(actions.filter((a) => a.type === 'sendFile')).toEqual([]);
  });

  it('an empty file is refused as unreadable and posts nothing', async () => {
    const { actions } = await open();
    pick(new File([], 'empty.txt'));
    expect((await screen.findByRole('alert')).textContent).toBe('That file could not be read. Pick it again.');
    expect(actions.filter((a) => a.type === 'sendFile')).toEqual([]);
  });

  it('shows the Worker\'s refusal as copy, not as the raw code', async () => {
    const actions: WebAction[] = [];
    const api: WebChatApi = {
      snapshot: async () => snapshotOf([]),
      action: async (action) => { actions.push(action); if (action.type === 'sendFile') throw new Error('E_ATTACHMENT_NOT_SAVED'); return snapshotOf([]); },
      newId: async () => { throw new Error('no text sends here'); },
      send: async () => { throw new Error('no text sends here'); },
      loaded: () => [],
    };
    render(<WebChat createDirectory={() => directory} access={createBrowserChatAccess(api)} auth={auth} pollMs={20} />);
    fireEvent.click(await screen.findByRole('button', { name: /Conversation 1\b/ }));
    await screen.findByRole('log', { name: 'Messages' });
    pick(new File([new Uint8Array([1])], 'a.txt'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The file could not be saved for sending. Free some browser storage and try again.');
  });

  it('an uploading row shows "Uploading… 40%" from progress 2/5', async () => {
    const uploading = row({ key: 'u1', seq: null, sender: 'alice', state: 'uploading', attachment: { mediaId: null, name: 'cat.png', size: 5, kind: 'image' } });
    const { progress } = await open([uploading]);
    progress('u1', 2, 5);
    const card = await screen.findByTestId('chat-attachment');
    await waitFor(() => expect(card.textContent).toContain('Uploading… 40%'));
  });

  it('a file row offers Download linking to ?download=1', async () => {
    const sent = row({ attachment: { mediaId: ID, name: 'report.pdf', size: 2048, kind: 'file' } });
    await open([sent]);
    const clicked: { href: string; download: string }[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.getAttribute('href')!, download: this.download }); });
    fireEvent.click(within(await screen.findByTestId('chat-attachment')).getByRole('button', { name: 'Download' }));
    expect(clicked).toEqual([{ href: `/api/media/${ID}?download=1`, download: 'report.pdf' }]);
    expect(screen.queryByRole('button', { name: 'Save as…' })).toBeNull();
    click.mockRestore();
  });

  it('draws an image inline from /api/media and offers Download under it', async () => {
    await open([row({ attachment: { mediaId: ID, name: 'cat.png', size: 5, kind: 'image' } })]);
    const img = await screen.findByRole('img', { name: 'cat.png' });
    expect(img.getAttribute('src')).toBe(`/api/media/${ID}`);
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  it('a failed upload offers Retry and Discard, and Discard reaches the Worker', async () => {
    const failed = row({ key: 'f1', seq: null, sender: 'alice', state: 'failed', attachment: { mediaId: null, name: 'cat.png', size: 5, kind: 'image' } });
    const { actions } = await open([failed]);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(actions).toContainEqual({ type: 'discard', clientMsgId: 'f1' }));
  });
});

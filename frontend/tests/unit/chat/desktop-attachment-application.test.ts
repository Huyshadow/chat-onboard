import { describe, expect, it } from 'vitest';
import { createDesktopAttachmentActions } from '../../../src/main/application/attachment-actions';
import type { AttachmentActionError, DesktopAttachmentDeps, InspectedFile, SavableMedia } from '../../../src/main/application/attachment-action-ports';

const photo: InspectedFile = { name: 'photo.png', size: 1200, mime: 'image/png' };

function fixture() {
  const calls: string[] = [];
  const state = {
    configured: true,
    source: '/tmp/photo.png' as string | null,
    file: photo as InspectedFile | null,
    media: null as SavableMedia | null,
    destination: '/tmp/out.png' as string | null,
    outcome: 'saved' as Awaited<ReturnType<SavableMedia['export']>>,
    hold: null as Promise<void> | null,
  };
  const deps: DesktopAttachmentDeps = {
    configured: () => state.configured,
    maxBytes: 200 * 1024 * 1024,
    pickSource: async (convId) => { calls.push(`pick:${convId}`); await state.hold; return state.source; },
    inspect: async () => { calls.push('inspect'); return state.file; },
    submit: async (input) => { calls.push(`submit:${input.convId}:${JSON.stringify(input.caption)}:${input.clientMsgId}:${input.file.name}`); return { clientMsgId: 'client-1' }; },
    resolveMedia: async () => state.media,
    pickDestination: async (name) => { calls.push(`dest:${name}`); await state.hold; return state.destination; },
  };
  state.media = { name: 'photo.png', export: async (to) => { calls.push(`export:${to}`); return state.outcome; } };
  return { calls, state, actions: createDesktopAttachmentActions(deps) };
}

const kind = (error: unknown) => (error as AttachmentActionError).kind;

describe('desktop attach', () => {
  it('refuses before any dialog when chat is not configured', async () => {
    const f = fixture();
    f.state.configured = false;
    await expect(f.actions.attach({ convId: 1, clientMsgId: 'k', ts: 1 })).rejects.toSatisfy((e) => kind(e) === 'not_configured');
    expect(f.calls).toEqual([]);
  });

  it('a cancelled picker queues nothing', async () => {
    const f = fixture();
    f.state.source = null;
    expect(await f.actions.attach({ convId: 1, clientMsgId: 'k', ts: 1 })).toEqual({ clientMsgId: null, queued: false });
    expect(f.calls).toEqual(['pick:1']);
  });

  it('inspects the picked source, then submits it with the empty caption default', async () => {
    const f = fixture();
    expect(await f.actions.attach({ convId: 7, clientMsgId: 'key-a', ts: 1 })).toEqual({ clientMsgId: 'client-1', queued: true });
    expect(f.calls).toEqual(['pick:7', 'inspect', 'submit:7:"":key-a:photo.png']);
    f.calls.length = 0;
    await f.actions.attach({ convId: 7, caption: 'hi', clientMsgId: 'key-b', ts: 1 });
    expect(f.calls[2]).toBe('submit:7:"hi":key-b:photo.png');
  });

  it.each([
    ['missing or not a regular file', null],
    ['empty', { ...photo, size: 0 }],
  ])('rejects a source that is %s as unreadable without submitting', async (_name, file) => {
    const f = fixture();
    f.state.file = file;
    await expect(f.actions.attach({ convId: 1, clientMsgId: 'k', ts: 1 })).rejects.toSatisfy((e) => kind(e) === 'unreadable');
    expect(f.calls.some((c) => c.startsWith('submit'))).toBe(false);
  });

  it('rejects an oversize file, accepts exactly the limit', async () => {
    const f = fixture();
    f.state.file = { ...photo, size: 200 * 1024 * 1024 + 1 };
    await expect(f.actions.attach({ convId: 1, clientMsgId: 'k', ts: 1 })).rejects.toSatisfy((e) => kind(e) === 'too_large');
    f.state.file = { ...photo, size: 200 * 1024 * 1024 };
    expect((await f.actions.attach({ convId: 1, clientMsgId: 'k', ts: 1 })).queued).toBe(true);
  });

  it('allows one dialog at a time and releases the slot after a failure', async () => {
    const f = fixture();
    let release!: () => void;
    f.state.hold = new Promise<void>((resolve) => { release = resolve; });
    const first = f.actions.attach({ convId: 1, clientMsgId: 'a', ts: 1 });
    await expect(f.actions.attach({ convId: 1, clientMsgId: 'b', ts: 1 })).rejects.toSatisfy((e) => kind(e) === 'busy');
    await expect(f.actions.saveAttachment('m')).rejects.toSatisfy((e) => kind(e) === 'busy');
    release();
    await first;
    f.state.hold = null;
    f.state.file = null;
    await expect(f.actions.attach({ convId: 1, clientMsgId: 'c', ts: 1 })).rejects.toSatisfy((e) => kind(e) === 'unreadable');
    f.state.file = photo;
    expect((await f.actions.attach({ convId: 1, clientMsgId: 'd', ts: 1 })).queued).toBe(true);
  });
});

describe('desktop save attachment', () => {
  it('rejects unknown media before any dialog', async () => {
    const f = fixture();
    f.state.media = null;
    await expect(f.actions.saveAttachment('m')).rejects.toSatisfy((e) => kind(e) === 'not_found');
    expect(f.calls).toEqual([]);
  });

  it('a cancelled save dialog exports nothing', async () => {
    const f = fixture();
    f.state.destination = null;
    expect(await f.actions.saveAttachment('m')).toEqual({ saved: false });
    expect(f.calls).toEqual(['dest:photo.png']);
  });

  it('exports to the chosen destination under the cleaned name', async () => {
    const f = fixture();
    expect(await f.actions.saveAttachment('m')).toEqual({ saved: true });
    expect(f.calls).toEqual(['dest:photo.png', 'export:/tmp/out.png']);
  });

  it.each(['not_found', 'download_failed', 'copy_failed'] as const)('reports a %s export as that failure', async (outcome) => {
    const f = fixture();
    f.state.outcome = outcome;
    await expect(f.actions.saveAttachment('m')).rejects.toSatisfy((e) => kind(e) === outcome);
    f.state.outcome = 'saved';
    expect((await f.actions.saveAttachment('m')).saved).toBe(true);
  });
});

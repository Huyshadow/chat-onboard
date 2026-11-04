import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopApi } from '../../../src/shared/desktop-api';
import { EVENTS } from '../../../src/shared/ipc/channel-names';

const electron = vi.hoisted(() => ({
  desktop: undefined as unknown,
  listeners: new Map<string, ((event: unknown, payload: unknown) => void)[]>(),
  invoke: vi.fn(async () => ({ ok: true })),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_name: string, value: unknown) => { electron.desktop = value; } },
  ipcRenderer: {
    invoke: electron.invoke,
    on: (name: string, listener: (event: unknown, payload: unknown) => void) => {
      const ls = electron.listeners.get(name) ?? [];
      ls.push(listener); electron.listeners.set(name, ls);
    },
    removeListener: () => {},
  },
}));
function emit(name: string, payload: unknown, port?: ReturnType<typeof portEnd>) {
  for (const listener of electron.listeners.get(name) ?? []) listener({ ports: port ? [port] : [] }, payload);
}
function portEnd() {
  const sent: { id: string; channel: string; envelope: { correlationId: string; payload: unknown } }[] = [];
  let listener: (e: { data: unknown }) => void = () => {};
  let closed = false;
  return {
    sent,
    postMessage: (request: (typeof sent)[number]) => { sent.push(request); },
    addEventListener: (_type: string, next: typeof listener) => { listener = next; },
    start: () => {},
    close: () => { closed = true; },
    isClosed: () => closed,
    answer: (index: number, data: unknown) => {
      const req = sent[index]!;
      listener({ data: { id: req.id, result: { ok: true, data, correlationId: req.envelope.correlationId } } });
    },
  };
}
let api: DesktopApi['chat'];
beforeEach(async () => {
  vi.resetModules(); electron.listeners.clear(); electron.invoke.mockReset(); electron.invoke.mockResolvedValue({ ok: true });
  await import('../../../src/preload/preload');
  api = (electron.desktop as DesktopApi).chat;
});

describe('preload draft session boundaries', () => {
  it.each(['save', 'import'] as const)('does not replay queued %s into the next account', async (operation) => {
    expect(typeof api.saveDraft).toBe('function');
    const old = operation === 'save' ? api.saveDraft({ convId: 1, text: 'alice draft' })
      : api.importLegacyDrafts({ rows: [{ convId: 1, text: 'alice legacy' }] });
    await api.configure({ user: 'bob', server: 'localhost:7001' });
    const next = portEnd(); emit(EVENTS.dalPort, { portId: 'next', session: 'bob@localhost:7001@device-b' }, next);
    expect(next.sent).toEqual([]);
    expect(await old).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it.each(['status', 'settings'] as const)('invalidates queued writes when another window changes the active identity via %s', async (via) => {
    emit(EVENTS.chatStatusChanged, { user: 'alice', server: 'localhost:7001' });
    const old = api.saveDraft({ convId: 1, text: 'alice' });
    if (via === 'settings') emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', server: 'localhost:7001', device: 'device-b' } } });
    emit(EVENTS.chatStatusChanged, { user: 'bob', server: 'localhost:7001' });
    const next = portEnd(); emit(EVENTS.dalPort, { session: 'bob@localhost:7001@device-b' }, next);
    expect(next.sent).toEqual([]);
    expect(await old).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it('rejects delayed old ports after local configure and device rotation', async () => {
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'alice', server: 'localhost:7001', device: 'device-a' } } });
    await api.configure({ user: 'bob', server: 'localhost:7001' });
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', server: 'localhost:7001', device: 'device-b' } } });
    const draft = api.saveDraft({ convId: 1, text: 'bob' });
    const stale = portEnd(); emit(EVENTS.dalPort, { session: 'alice@localhost:7001@device-a' }, stale);
    expect(stale.isClosed()).toBe(true); expect(stale.sent).toEqual([]);
    const current = portEnd(); emit(EVENTS.dalPort, { session: 'bob@localhost:7001@device-b' }, current);
    current.answer(0, { saved: true }); expect(await draft).toMatchObject({ ok: true });
    emit(EVENTS.settingsChanged, { settings: { chat: null } });
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', server: 'localhost:7001', device: 'device-new' } } });
    const newer = api.saveDraft({ convId: 1, text: 'new device' });
    const oldDevice = portEnd(); emit(EVENTS.dalPort, { session: 'bob@localhost:7001@device-b' }, oldDevice);
    expect(oldDevice.isClosed()).toBe(true); expect(oldDevice.sent).toEqual([]);
    const newDevice = portEnd(); emit(EVENTS.dalPort, { session: 'bob@localhost:7001@device-new' }, newDevice);
    newDevice.answer(0, { saved: true }); expect(await newer).toMatchObject({ ok: true });
  });

  it('rejects pending stale success and supports same-session detach/recovery', async () => {
    expect(typeof api.saveDraft).toBe('function');
    const first = portEnd(); emit(EVENTS.dalPort, { session: 'alice@localhost:7001@device-a' }, first);
    const old = api.saveDraft({ convId: 1, text: 'old' });
    emit(EVENTS.dalPort, null);
    first.answer(0, { saved: true });
    expect(await old).toMatchObject({ ok: false });
    const current = api.saveDraft({ convId: 1, text: 'new' });
    const recovered = portEnd(); emit(EVENTS.dalPort, { session: 'alice@localhost:7001@device-a' }, recovered);
    expect(recovered.sent.map((m) => m.envelope.payload)).toEqual([{ convId: 1, text: 'new' }]);
    recovered.answer(0, { saved: true });
    expect(await current).toMatchObject({ ok: true });
  });

  it('does not queue draft writes during a pending configuration and recovers after failure', async () => {
    expect(typeof api.saveDraft).toBe('function');
    let finish: (reply: { ok: boolean; error?: { code: string } }) => void = () => {};
    electron.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const configuring = api.configure(null);
    const draft = api.saveDraft({ convId: 1, text: 'stale' });
    const next = portEnd(); emit(EVENTS.dalPort, { session: 'alice@localhost:7001@device-a' }, next);
    expect(next.sent).toEqual([]);
    expect(await draft).toMatchObject({ ok: false });
    finish({ ok: false, error: { code: 'E_NOT_SAVED' } });
    await configuring;
    const recovered = api.saveDraft({ convId: 1, text: 'kept' });
    const fresh = portEnd(); emit(EVENTS.dalPort, { session: 'alice@localhost:7001@device-a' }, fresh);
    expect(fresh.sent).toHaveLength(1);
    fresh.answer(0, { saved: true });
    expect(await recovered).toMatchObject({ ok: true });
  });
});

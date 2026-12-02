import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopApi } from '../../../src/shared/desktop-api';
import { EVENTS } from '../../../src/shared/ipc/channel-names';

const electron = vi.hoisted(() => ({
  desktop: undefined as unknown,
  listeners: new Map<string, ((event: unknown, payload: unknown) => void)[]>(),
  invoke: vi.fn(async (_channel: string, _envelope?: unknown): Promise<unknown> => ({ ok: true })),
}));
// The login reply says only that it worked; the preload reads who signed in from the status that follows it.
const answer = async (channel: string): Promise<unknown> =>
  channel === 'chat:login' ? { ok: true, data: { ok: true } } : channel === 'chat:status' ? { ok: true, data: { user: 'bob' } } : { ok: true };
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
  vi.resetModules(); electron.listeners.clear(); electron.invoke.mockReset(); electron.invoke.mockImplementation(answer);
  await import('../../../src/preload/preload');
  api = (electron.desktop as DesktopApi).chat;
});

describe('preload account calls', () => {
  it('exposes login and logout, not configure', () => {
    expect(typeof api.login).toBe('function');
    expect(typeof api.logout).toBe('function');
    expect('configure' in api).toBe(false);
  });

  it('sends the account name and password to chat:login and returns what main answered', async () => {
    const result = await api.login({ login: 'bob', password: 'pw' });
    expect(electron.invoke).toHaveBeenCalledWith('chat:login', expect.objectContaining({ payload: { login: 'bob', password: 'pw' } }));
    expect(result).toEqual({ ok: true, data: { ok: true } });
  });

  it('adopts the signed-in user from the status that follows a login', async () => {
    emit(EVENTS.chatStatusChanged, { user: 'alice' });
    const old = api.saveDraft({ convId: 1, text: 'alice' });
    await api.login({ login: 'bob', password: 'pw' });
    const stale = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, stale);
    expect(stale.isClosed()).toBe(true);
    expect(await old).toMatchObject({ ok: false });
  });

  it('a refused login changes no session', async () => {
    electron.invoke.mockImplementation(async (channel: string) => (channel === 'chat:login' ? { ok: true, data: { ok: false, code: 'invalid_credentials' } } : answer(channel)));
    emit(EVENTS.chatStatusChanged, { user: 'alice' });
    expect(await api.login({ login: 'bob', password: 'bad' })).toEqual({ ok: true, data: { ok: false, code: 'invalid_credentials' } });
    expect(electron.invoke).not.toHaveBeenCalledWith('chat:status', expect.anything());
  });
});

describe('preload draft session boundaries', () => {
  it('does not replay queued saves into the next account', async () => {
    expect(typeof api.saveDraft).toBe('function');
    const old = api.saveDraft({ convId: 1, text: 'alice draft' });
    await api.login({ login: 'bob', password: 'pw' });
    const next = portEnd(); emit(EVENTS.dalPort, { portId: 'next', session: 'bob@device-b' }, next);
    expect(next.sent).toEqual([]);
    expect(await old).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it.each(['status', 'settings'] as const)('invalidates queued writes when another window changes the active identity via %s', async (via) => {
    emit(EVENTS.chatStatusChanged, { user: 'alice' });
    const old = api.saveDraft({ convId: 1, text: 'alice' });
    if (via === 'settings') emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', device: 'device-b' } } });
    emit(EVENTS.chatStatusChanged, { user: 'bob' });
    const next = portEnd(); emit(EVENTS.dalPort, { session: 'bob@device-b' }, next);
    expect(next.sent).toEqual([]);
    expect(await old).toMatchObject({ ok: false, error: { code: 'E_CHAT_UNAVAILABLE' } });
  });

  it('rejects delayed old ports after local configure and device rotation', async () => {
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'alice', device: 'device-a' } } });
    await api.login({ login: 'bob', password: 'pw' });
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', device: 'device-b' } } });
    const draft = api.saveDraft({ convId: 1, text: 'bob' });
    const stale = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, stale);
    expect(stale.isClosed()).toBe(true); expect(stale.sent).toEqual([]);
    const current = portEnd(); emit(EVENTS.dalPort, { session: 'bob@device-b' }, current);
    current.answer(0, { saved: true }); expect(await draft).toMatchObject({ ok: true });
    emit(EVENTS.settingsChanged, { settings: { chat: null } });
    emit(EVENTS.settingsChanged, { settings: { chat: { user: 'bob', device: 'device-new' } } });
    const newer = api.saveDraft({ convId: 1, text: 'new device' });
    const oldDevice = portEnd(); emit(EVENTS.dalPort, { session: 'bob@device-b' }, oldDevice);
    expect(oldDevice.isClosed()).toBe(true); expect(oldDevice.sent).toEqual([]);
    const newDevice = portEnd(); emit(EVENTS.dalPort, { session: 'bob@device-new' }, newDevice);
    newDevice.answer(0, { saved: true }); expect(await newer).toMatchObject({ ok: true });
  });

  it('rejects pending stale success and supports same-session detach/recovery', async () => {
    expect(typeof api.saveDraft).toBe('function');
    const first = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, first);
    const old = api.saveDraft({ convId: 1, text: 'old' });
    emit(EVENTS.dalPort, null);
    first.answer(0, { saved: true });
    expect(await old).toMatchObject({ ok: false });
    const current = api.saveDraft({ convId: 1, text: 'new' });
    const recovered = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, recovered);
    expect(recovered.sent.map((m) => m.envelope.payload)).toEqual([{ convId: 1, text: 'new' }]);
    recovered.answer(0, { saved: true });
    expect(await current).toMatchObject({ ok: true });
  });

  it('does not queue draft writes during a pending configuration and recovers after failure', async () => {
    expect(typeof api.saveDraft).toBe('function');
    let finish: (reply: { ok: boolean; error?: { code: string } }) => void = () => {};
    electron.invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const configuring = api.logout();
    const draft = api.saveDraft({ convId: 1, text: 'stale' });
    const next = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, next);
    expect(next.sent).toEqual([]);
    expect(await draft).toMatchObject({ ok: false });
    finish({ ok: false, error: { code: 'E_NOT_SAVED' } });
    await configuring;
    const recovered = api.saveDraft({ convId: 1, text: 'kept' });
    const fresh = portEnd(); emit(EVENTS.dalPort, { session: 'alice@device-a' }, fresh);
    expect(fresh.sent).toHaveLength(1);
    fresh.answer(0, { saved: true });
    expect(await recovered).toMatchObject({ ok: true });
  });
});

describe('preload reactBatch', () => {
  it('passes a REACT batch on to the chat port as it is: ids, order, effect only on a long press', async () => {
    const port = portEnd();
    emit(EVENTS.chatPort, { portId: 'p1' }, port);
    const ops = [
      { client_react_id: 'r1', msg: 3, op: 'add' as const, emoji: 'heart', effect: 'big' as const },
      { client_react_id: 'r2', msg: 3, op: 'add' as const, emoji: 'heart' },
      { client_react_id: 'r3', msg: 3, op: 'clear' as const },
    ];
    void api.reactBatch({ convId: 7, ops });
    await vi.waitFor(() => expect(port.sent).toHaveLength(1));
    expect(port.sent.map((r) => [r.channel, r.envelope.payload])).toEqual([['chat:reactBatch', { convId: 7, ops }]]);
  });
});

describe('preload reactPull', () => {
  it('asks the chat port for the priority pull of a reconnect or app start and settles with its answer', async () => {
    const port = portEnd();
    emit(EVENTS.chatPort, { portId: 'p1' }, port);
    const pulled = api.reactPull();
    await vi.waitFor(() => expect(port.sent).toHaveLength(1));
    expect(port.sent.map((r) => [r.channel, r.envelope.payload])).toEqual([['chat:reactPull', undefined]]);
    port.answer(0, { pulled: true });
    expect(await pulled).toMatchObject({ ok: true });
  });
});

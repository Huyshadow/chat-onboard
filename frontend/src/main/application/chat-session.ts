import {
  blockedState,
  ChatSessionError,
  type ChatConfiguration,
  type ChatTarget,
  type DatabaseFailure,
  type DesktopChatStatus,
  type KeyState,
} from '@shared/domain/chat-session-domain';
import type { DesktopChatSession, DesktopSessionDeps } from './chat-session-ports';

export function createDesktopChatSession(deps: DesktopSessionDeps): DesktopChatSession {
  const current = () => deps.settings.current();
  let storageWarning: DesktopChatStatus['storageWarning'];
  let keyState: KeyState | null = null;
  let dbFailure: DatabaseFailure | null = null;
  let started = false;
  let ended = false;
  let leaving = 0;
  let configuration = 0;
  let dalConfiguration: number | null = null;
  let databaseConfiguration: number | null = null;

  function status(): DesktopChatStatus {
    const chat = current();
    const worker = deps.worker.status();
    const blocked = blockedState(keyState, chat !== null && deps.database.unavailable(), dbFailure);
    return {
      state: ended ? 'signedOut' : (blocked ?? worker.state),
      node: worker.node,
      user: chat?.user ?? null,
      device: chat?.device ?? null,
      pending: worker.pending,
      ...(storageWarning && { storageWarning }),
      ...(worker.engine !== undefined && { engine: worker.engine }),
      ...(worker.sends !== undefined && { sends: worker.sends }),
    };
  }

  async function startChat(chat: ChatTarget): Promise<void> {
    await deps.worker.start({ user: chat.user, device: chat.device, servers: deps.servers });
    started = true;
  }

  async function stopChat(): Promise<void> {
    started = false;
    await deps.worker.stop();
  }

  // `generation` is the configure call this sign-in serves. A configure takes its number when it is called,
  // not when it reaches the front of the queue, so one that arrives during the settings write is still seen.
  // Resume and reset have no number of their own and serve whatever is current when they start running.
  async function signIn(chat: ChatTarget, generation: number = configuration): Promise<void> {
    dalConfiguration = null;
    databaseConfiguration = null;
    if (started) await stopChat();
    dbFailure = null;
    const dir = deps.storeDir(chat);
    let loaded;
    try {
      loaded = await deps.keys.load(dir);
    } catch (err) {
      deps.log.error('db.key_load_failed', { code: (err as { code?: string }).code ?? 'unknown' });
      keyState = 'keystore_unavailable';
      await deps.database.open(null);
      deps.announce();
      return;
    }
    if (loaded.status !== 'ok') {
      keyState = loaded.status === 'lost' ? 'key_lost' : 'keystore_unavailable';
      await deps.database.open(null);
      deps.announce();
      return;
    }
    keyState = null;
    databaseConfiguration = generation;
    const opened = await deps.database.open({ dir, key: loaded.key, user: chat.user, device: chat.device });
    if (!opened.ok) {
      deps.log.warn('db.open_failed', { code: opened.code ?? 'unknown' });
      if (opened.code === 'E_DB_KEY') keyState = 'key_lost';
      else dbFailure = opened.code === 'E_DB_NEWER' ? 'E_DB_NEWER' : 'E_DB_OPEN_FAILED';
      deps.announce();
      return;
    }
    const now = current();
    if (generation === configuration && now?.user === chat.user && now.device === chat.device) {
      dalConfiguration = generation;
      deps.retargetDal();
      await startChat(chat);
    }
    if (started) storageWarning = undefined;
  }

  // Sign-out drains the worker for up to 2 s; a sign-in submitted in that window must not start beside it.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work);
    tail = run.catch(() => undefined);
    return run;
  }

  async function configureNow(input: ChatConfiguration | null, generation: number, opts: { device?: string; ended?: boolean }): Promise<void> {
    if (input === null) {
      const previous = current();
      let cleanup = { cleared: true };
      if (previous) cleanup = await deps.database.clearDrafts();
      await stopChat();
      await deps.database.open(null);
      keyState = null;
      await deps.settings.save(null);
      ended = opts.ended === true;
      if (previous) await deps.signedOut?.(previous);
      storageWarning = cleanup.cleared ? undefined : 'draft_cleanup_incomplete';
      return;
    }
    const previous = current();
    // The device id names the local store, so it is kept only for the same user: a store carries that user's outbox and cursors.
    const chat: ChatTarget = { user: input.user, device: opts.device ?? (previous?.user === input.user ? previous.device : deps.newDevice()) };
    ended = false;
    await deps.settings.save(chat);
    await signIn(chat, generation);
  }

  async function configure(input: ChatConfiguration | null, opts: { device?: string; ended?: boolean } = {}): Promise<void> {
    const generation = ++configuration;
    leaving++;
    try {
      await serial(() => configureNow(input, generation, opts));
    } finally {
      leaving--;
    }
  }

  return {
    status,
    dalReady: () => dalConfiguration === configuration,

    async login(login, password) {
      // The account service ties the session to the device the chat worker will say HELLO with, so it is chosen before
      // the call, when the user is not known yet: the install's saved device, or a new one on a first sign-in.
      const device = current()?.device ?? deps.newDevice();
      const { user } = await deps.auth.login(login, password, device);
      await configure({ user: user.id }, { device });
    },

    async logout() {
      await configure(null);
      return deps.auth.logout();
    },

    async sessionEnded() {
      if (current() === null) return;
      await configure(null, { ended: true });
      deps.announce();
    },

    configure: (input) => configure(input),

    resume: () =>
      serial(async () => {
        const restored = await deps.auth.restore();
        const chat = current();
        if (restored && chat?.user === restored.user.id) {
          await signIn(chat);
          return;
        }
        // Nothing remembered, or it is over, or it is another account's: the login screen shows, and what the
        // saved identity opened stays on disk. The files of the identity the screen leaves are not read here.
        if (restored) await deps.auth.logout();
        if (chat) {
          await deps.settings.save(null);
          await deps.signedOut?.(chat);
        }
      }),

    tryAgain: () =>
      serial(async () => {
        const chat = current();
        if (chat) await signIn(chat);
      }),

    reset: () =>
      serial(async () => {
        const chat = current();
        if (!chat) throw new ChatSessionError('not_configured');
        if (keyState !== 'key_lost' && dbFailure !== 'E_DB_OPEN_FAILED') throw new ChatSessionError('not_resettable');
        const dir = deps.storeDir(chat);
        await stopChat();
        await deps.database.open(null);
        await deps.keys.reset(dir);
        keyState = null;
        dbFailure = null;
        await signIn(chat);
      }),

    databaseState(open) {
      deps.announce();
      if (!open) return;
      dbFailure = null;
      const generation = databaseConfiguration;
      void serial(async () => {
        const chat = current();
        if (chat && !started && keyState === null && leaving === 0 && generation !== null && generation === configuration && !deps.database.unavailable()) {
          dalConfiguration = generation;
          deps.retargetDal();
          await startChat(chat);
        }
      }).catch((err: unknown) => deps.log.error('chat.resume_failed', { err }));
    },
  };
}

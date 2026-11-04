import type { Logger } from '../platform/logger';
import { createPortRouter, type PortRouter, type ServedPort } from '../platform/port-router';
import { IpcError } from '../shared/ipc/errors';
import { MIGRATE_CHANNELS } from '../shared/ipc/migrate';
import { DAL_CHAT_CHANNELS, DAL_WINDOW_CHANNELS, type ChatSnapshot, type ConvMeta, type StoredMessage } from '../shared/ipc/dal';
import { ToDb, type FromDb } from './control-protocol';
import { KeyMismatchError, openChatDatabase, type ChatDatabase } from './database';
import { SchemaError } from './schema';

export interface DbRuntimeDeps {
  post(message: FromDb): void;
  log: Logger;
  openDatabase?(opts: { file: string; key: Buffer; log: Logger }): ChatDatabase;
  timeoutSignal?(ms: number): AbortSignal;
}

export interface DbRuntime {
  handle(raw: unknown, ports?: readonly ServedPort[]): void;
}

const KEY_BYTES = 32;

export function createDbRuntime(deps: DbRuntimeDeps): DbRuntime {
  const { post, log } = deps;
  const openDatabase = deps.openDatabase ?? openChatDatabase;
  let db: ChatDatabase | null = null;
  let user = '';
  const attached = new Map<ServedPort, { role: 'window' | 'chat' | 'migrate'; abort: AbortController }>();
  let lifetime = new AbortController();
  let windowQuiesced = false;
  let allowLegacyDraftImport = false;

  const current = (): ChatDatabase => {
    if (!db) throw new Error('database is not open');
    return db;
  };
  const timeout = deps.timeoutSignal && { timeoutSignal: deps.timeoutSignal };

  const windowRouter: PortRouter = createPortRouter({
    log,
    channels: DAL_WINDOW_CHANNELS,
    busy: { code: 'E_CHAT_UNAVAILABLE', message: 'Chat is not responding' },
    ...timeout,
    handle: async (channel, req, ctx) => {
      if (windowQuiesced || ctx.signal.aborted) throw new IpcError('E_CHAT_UNAVAILABLE', 'Chat is not responding', true);
      const database = current();
      switch (channel.name) {
        case 'chat:conversations': return database.conversations();
        case 'chat:messages': return database.messages(user, req as Parameters<ChatDatabase['messages']>[1]);
        case 'chat:loadDraft': return database.loadDraft((req as { convId: number }).convId);
        case 'chat:saveDraft': {
          const { convId, text } = req as { convId: number; text: string };
          return database.saveDraft(convId, text);
        }
        case 'chat:search': return database.search((req as { query: string }).query, AbortSignal.any([ctx.signal, lifetime.signal]));
        case 'chat:legacyDraftState': return database.legacyDraftState();
        case 'chat:importLegacyDrafts':
          if (!allowLegacyDraftImport) throw new IpcError('E_CHAT_UNAVAILABLE', 'Legacy draft import is disabled');
          return database.importDrafts((req as { rows: { convId: number; text: string }[] }).rows);
        case 'chat:finishLegacyDraftImport':
          if (!allowLegacyDraftImport) throw new IpcError('E_CHAT_UNAVAILABLE', 'Legacy draft import is disabled');
          return database.finishLegacyDraftImport();
        default: throw new Error('unhandled window channel');
      }
    },
  });

  const chatRouter: PortRouter = createPortRouter({
    log,
    channels: DAL_CHAT_CHANNELS,
    busy: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' },
    ...timeout,
    handle: async (channel, req) => {
      const database = current();
      if (channel.name === 'dal:load') return database.load();
      if (channel.name === 'dal:appendPage') {
        return { stored: database.appendPage(req as { convId: number; messages: StoredMessage[]; meta: ConvMeta }) };
      }
      database.saveState(req as ChatSnapshot);
      return { saved: true };
    },
  });

  const migrateRouterFor = (portId: string): PortRouter => createPortRouter({
    log,
    channels: MIGRATE_CHANNELS,
    busy: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' },
    ...timeout,
    handle: async (channel, req) => {
      const database = current();
      if (channel.name === 'migrate:begin') {
        database.migrateBegin();
        return { ok: true };
      }
      if (channel.name === 'migrate:appendLegacy') {
        return { stored: database.migrateAppend((req as { messages: StoredMessage[] }).messages) };
      }
      const result = database.migrateFinish(req as ChatSnapshot);
      post({ type: 'migrated', portId, convs: result.convs, messages: result.messages });
      return result;
    },
  });

  function closePorts(role?: 'window') {
    for (const [port, entry] of [...attached]) {
      if (role && entry.role !== role) continue;
      entry.abort.abort();
      port.close();
      attached.delete(port);
    }
  }

  function closeDatabase() {
    lifetime.abort();
    closePorts();
    if (!db) return;
    const old = db;
    db = null;
    try {
      old.checkpoint();
    } catch (err) {
      log.warn('db.checkpoint_failed', { err });
    }
    try {
      old.close();
    } catch (err) {
      log.warn('db.close_failed', { err });
    }
  }

  function open(msg: Extract<ToDb, { type: 'open' }>) {
    closeDatabase();
    lifetime = new AbortController();
    windowQuiesced = false;
    allowLegacyDraftImport = msg.allowLegacyDraftImport;
    const key = Buffer.from(msg.key, 'base64');
    if (key.length !== KEY_BYTES) {
      log.warn('db.open_failed', { reason: 'key_length' });
      post({ type: 'opened', ok: false, code: 'E_DB_OPEN_FAILED' });
      return;
    }
    try {
      db = openDatabase({ file: msg.file, key, log });
      user = msg.user;
      post({ type: 'opened', ok: true, hasData: db.hasData() });
    } catch (err) {
      const newer = err instanceof SchemaError && err.kind === 'newer';
      const wrongKey = err instanceof KeyMismatchError;
      const reason = newer ? 'newer' : wrongKey ? 'key' : 'error';
      log.warn('db.open_failed', { reason, err });
      post({ type: 'opened', ok: false, code: newer ? 'E_DB_NEWER' : wrongKey ? 'E_DB_KEY' : 'E_DB_OPEN_FAILED' });
    }
  }

  return {
    handle(raw, ports = []) {
      const parsed = ToDb.safeParse(raw);
      if (!parsed.success) {
        log.warn('db.bad_control');
        return;
      }
      const msg = parsed.data;
      switch (msg.type) {
        case 'open':
          open(msg);
          return;
        case 'close':
          closeDatabase();
          post({ type: 'closed' });
          return;
        case 'clearDrafts': {
          windowQuiesced = true;
          closePorts('window');
          let cleared = false;
          try {
            if (db) {
              db.clearDrafts();
              cleared = true;
            }
          } catch (err) {
            log.warn('db.draft_cleanup_failed', { err });
          }
          post({ type: 'draftsCleared', requestId: msg.requestId, cleared });
          return;
        }
        case 'port': {
          const port = ports[0];
          if (!port) {
            log.warn('db.port_missing', { role: msg.role });
            return;
          }
          if (msg.role === 'window' && windowQuiesced) { port.close(); return; }
          const abort = new AbortController();
          attached.set(port, { role: msg.role, abort });
          const tracked: ServedPort = {
            post: (m) => port.post(m),
            onMessage: (l) => port.onMessage(l),
            onClose: (l) =>
              port.onClose(() => {
                attached.delete(port);
                abort.abort();
                l();
              }),
            close: () => { abort.abort(); attached.delete(port); port.close(); },
          };
          (msg.role === 'window' ? windowRouter : msg.role === 'chat' ? chatRouter : migrateRouterFor(msg.portId)).attach(tracked, msg.portId, msg.peerId, abort.signal);
          return;
        }
        case 'mediaInfo': {
          let media = null;
          try {
            media = db?.mediaInfo(msg.mediaId) ?? null;
          } catch (err) {
            log.warn('db.media_info_failed', { err });
          }
          post({ type: 'mediaInfo', requestId: msg.requestId, media });
        }
      }
    },
  };
}

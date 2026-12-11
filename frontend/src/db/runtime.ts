import type { Logger } from '../platform/logger';
import { createPortRouter, type PortRouter, type ServedPort } from '../platform/port-router';
import { IpcError } from '../shared/ipc/errors';
import type { ReactPartName } from '../shared/domain/chat-domain';
import { DAL_CHAT_CHANNELS, DAL_WINDOW_CHANNELS, type ChatSnapshot, type ConversationRecord, type ConvMeta, type ReactRecord, type StoredMessage, type WriteOp } from '../shared/ipc/dal';
import { conversationRecordOf, conversationTitleOf, type ConversationTitleRow, type LogRow, type MemberRecord, type ReactUploadRecord, type ReceiptRow, type SyncPage } from '../shared/domain/chat-domain';
import { ToDb, type FromDb } from './adapters/control/control-protocol';
import { InterruptedImportError, KeyMismatchError, openChatDatabase, type ChatDatabase, type DbAccount } from './adapters/sqlite/database';
import { SchemaError } from './adapters/sqlite/schema';
import { tryLockDatabase } from './adapters/sqlite/file-lock';
import type { DbReader } from './read-client';

export interface DbRuntimeDeps {
  post(message: FromDb): void;
  log: Logger;
  openDatabase?(opts: { file: string; key: Buffer; log: Logger; account?: DbAccount }): ChatDatabase;
  openReader?(opts: { file: string; key: Buffer; user: string; log: Logger }): DbReader & { close(): Promise<void> };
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
  let reader: ReturnType<NonNullable<DbRuntimeDeps['openReader']>> | undefined;
  let unlock: (() => void) | undefined;
  let retryOpen: ReturnType<typeof setTimeout> | undefined;
  const writers = new Map<string, number>();
  let user = '';
  const attached = new Map<ServedPort, { role: 'window' | 'chat'; abort: AbortController }>();
  let lifetime = new AbortController();
  let windowQuiesced = false;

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
      const reads = reader ?? database;
      switch (channel.name) {
        case 'chat:conversations': return reads.conversations();
        case 'chat:messages': return reads.messages(user, req as Parameters<ChatDatabase['messages']>[1]);
        case 'chat:loadDraft': return database.loadDraft((req as { convId: number }).convId);
        case 'chat:saveDraft': {
          const { convId, text } = req as { convId: number; text: string };
          return database.saveDraft(convId, text);
        }
        case 'chat:keptTitles': return { items: database.reactions.conversations().map((r) => conversationTitleOf(r, database.reactions.members(r.convId))) };
        case 'chat:keepTitles': {
          const now = Date.now();
          const { items } = req as { items: ConversationTitleRow[] };
          database.reactions.upsertConversations(items.map((t) => conversationRecordOf(t, now)));
          // The names the reactions dialog shows, offline too.
          for (const t of items) if (t.members.length > 0) database.reactions.upsertMembers(t.convId, t.members);
          return { saved: true };
        }
        case 'chat:search': return reads.search((req as { query: string }).query, AbortSignal.any([ctx.signal, lifetime.signal]));
        default: throw new Error('unhandled window channel');
      }
    },
  });

  const chatRouter: PortRouter = createPortRouter({
    log,
    channels: DAL_CHAT_CHANNELS,
    busy: { code: 'E_DB_UNAVAILABLE', message: 'Database is not responding' },
    ...timeout,
    handle: async (channel, req, _ctx, portId) => {
      const database = current();
      const epoch = writers.get(portId);
      if (epoch === undefined) throw new IpcError('E_FENCED', 'This engine does not own database writes');
      if (channel.name === 'dal:claimWriter') return { epoch };
      return database.withWriterEpoch(epoch, () => handleChatRequest(database, channel.name, req));
    },
  });

  // The epoch is scoped to one synchronous request so window writes have no engine epoch.
  function handleChatRequest(database: ChatDatabase, channel: string, req: unknown): unknown {
    const reactions = database.reactions;
    switch (channel) {
      case 'dal:load': return database.load();
      case 'dal:appendPage': return { stored: database.appendPage(req as { convId: number; messages: StoredMessage[]; meta: ConvMeta }) };
      case 'dal:saveState':
        database.saveState(req as ChatSnapshot);
        return { saved: true };
      case 'dal:applyUpdates': {
        const { messages, syncedIds, pts, snapshot, readIds, recalls, heads } = req as {
          messages: StoredMessage[]; syncedIds: [number, number][]; pts: number; snapshot?: boolean; readIds?: [number, number][]; recalls?: { convId: number; serverId: number }[];
          heads?: SyncPage['heads'];
        };
        const page: SyncPage = {
          messages, syncedIds: new Map(syncedIds), pts, ...(snapshot ? { snapshot } : {}), ...(readIds && { readIds: new Map(readIds) }), ...(recalls && { recalls }),
          ...(heads && { heads }),
        };
        try {
          database.applyUpdates(page);
        } catch (err) {
          // G10: a full disk is not worth retrying; the engine stops catch-up and shows "Storage full".
          if (/SQLITE_FULL|database or disk is full/i.test(String(err))) throw new IpcError('E_STORAGE_FULL', 'Storage is full');
          throw err;
        }
        return { saved: true };
      }
      case 'dal:syncState': return { pts: database.loadPts(), serverOffset: database.loadServerOffset(), syncedIds: [...database.loadSyncedIds()] };
      case 'dal:saveServerOffset':
        database.saveServerOffset((req as { offsetMs: number }).offsetMs);
        return { saved: true };
      case 'dal:saveReceipts':
        database.saveReceipts(req as ReceiptRow[]);
        return { saved: true };
      case 'dal:receipts': return database.loadReceipts();
      case 'dal:historyFrom': return { historyFrom: database.loadHistoryFrom((req as { convId: number }).convId) };
      case 'dal:saveHistory': {
        const { convId, messages, historyFrom } = req as { convId: number; messages: StoredMessage[]; historyFrom: number };
        try {
          database.saveHistory(convId, messages, historyFrom);
        } catch (err) {
          if (/SQLITE_FULL|database or disk is full/i.test(String(err))) throw new IpcError('E_STORAGE_FULL', 'Storage is full');
          throw err;
        }
        return { saved: true };
      }
      case 'dal:clearCache':
        database.clearCacheKeepUnsent();
        return { saved: true };
      case 'dal:writeBatch':
        try {
          database.writeBatch(req as WriteOp[]);
        } catch (err) {
          if (/SQLITE_FULL|database or disk is full/i.test(String(err))) throw new IpcError('E_STORAGE_FULL', 'Storage is full');
          throw err;
        }
        return { saved: true };
      case 'dal:loadUnsent': return database.loadUnsent();
      case 'dal:maxClientMsgId': return { clientMsgId: database.maxClientMsgId((req as { device?: string }).device) };
      case 'dal:messageReacts': {
        const { convId, seq } = req as { convId: number; seq: number };
        return reactions.messageReacts(convId, seq);
      }
      case 'dal:applyReactLog': {
        const { convId, rows, lastSeq, syncedAt, play } = req as { convId: number; rows: LogRow[]; lastSeq: number; syncedAt?: number; play?: boolean };
        return { applied: reactions.applyReactLog(convId, rows, lastSeq, { ...(syncedAt !== undefined && { syncedAt }), ...(play && { play }) }) };
      }
      case 'dal:reactLastSeq': return { seq: reactions.reactLastSeq((req as { convId: number }).convId) };
      case 'dal:markReactResync': {
        const { convId, logStartSeq } = req as { convId: number; logStartSeq: number };
        reactions.markReactResync(convId, logStartSeq);
        return { saved: true };
      }
      case 'dal:reactStates': {
        const { convId, serverIds } = req as { convId: number; serverIds: number[] };
        return reactions.reactStates(convId, serverIds);
      }
      case 'dal:markReactStale': {
        const { convId, serverIds } = req as { convId: number; serverIds: number[] };
        reactions.markReactStale(convId, serverIds);
        return { saved: true };
      }
      case 'dal:staleReacts': return reactions.staleReacts((req as { convId: number }).convId);
      case 'dal:dueReactChats': {
        const { now, limit } = req as { now: number; limit: number };
        return reactions.dueReactChats(now, limit);
      }
      case 'dal:knownRevs': {
        const { convId, serverIds } = req as { convId: number; serverIds: number[] };
        return reactions.knownRevs(convId, serverIds);
      }
      case 'dal:markReactionPlayed': {
        const { convId, seq, rev } = req as { convId: number; seq: number; rev: number };
        reactions.markReactionPlayed(convId, seq, rev);
        return { saved: true };
      }
      case 'dal:upsertMembers': {
        const { convId, rows } = req as { convId: number; rows: MemberRecord[] };
        reactions.upsertMembers(convId, rows);
        return { saved: true };
      }
      case 'dal:members': return reactions.members((req as { convId: number }).convId);
      case 'dal:upsertConversations':
        reactions.upsertConversations(req as ConversationRecord[]);
        return { saved: true };
      case 'dal:conversations': return reactions.conversations();
      case 'dal:upsertReacts': {
        const { rows, catalogueRev } = req as { rows: ReactRecord[]; catalogueRev?: number };
        reactions.upsertReacts(rows, catalogueRev);
        return { saved: true };
      }
      case 'dal:reacts': return reactions.reacts();
      case 'dal:myReacts': return reactions.myReacts((req as { ownerId: string }).ownerId);
      case 'dal:reactsRev': return { rev: reactions.reactsRev() };
      case 'dal:reactUploads': return reactions.reactUploads();
      case 'dal:saveReactUpload':
        reactions.saveReactUpload(req as ReactUploadRecord);
        return { saved: true };
      case 'dal:deleteReactUpload':
        reactions.deleteReactUpload((req as { uploadId: string }).uploadId);
        return { saved: true };
      case 'dal:finishReactUpload': {
        const { uploadId, react } = req as { uploadId: string; react: ReactRecord };
        reactions.finishReactUpload(uploadId, react);
        return { saved: true };
      }
      case 'dal:setReactStill': {
        const { reactKey, rev, staticPath } = req as { reactKey: string; rev: number; staticPath: string };
        return { saved: reactions.setReactStill(reactKey, rev, staticPath) };
      }
      case 'dal:setReactPart': {
        const { reactKey, rev, part, localPath } = req as { reactKey: string; rev: number; part: ReactPartName; localPath: string };
        return { saved: reactions.setReactPart(reactKey, rev, part, localPath) };
      }
      default: throw new Error('unhandled chat channel');
    }
  }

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
    clearTimeout(retryOpen);
    retryOpen = undefined;
    closePorts();
    writers.clear();
    const read = reader;
    reader = undefined;
    void read?.close().catch((err: unknown) => log.warn('db.reader_close_failed', { err }));
    const old = db;
    db = null;
    try {
      old?.checkpoint();
    } catch (err) {
      log.warn('db.checkpoint_failed', { err });
    }
    try {
      old?.close();
    } catch (err) {
      log.warn('db.close_failed', { err });
    } finally {
      const release = unlock;
      unlock = undefined;
      try { release?.(); }
      catch (err) { log.warn('db.unlock_failed', { err }); }
    }
  }

  function open(msg: Extract<ToDb, { type: 'open' }>) {
    closeDatabase();
    lifetime = new AbortController();
    windowQuiesced = false;
    const key = Buffer.from(msg.key, 'base64');
    if (key.length !== KEY_BYTES) {
      log.warn('db.open_failed', { reason: 'key_length' });
      post({ type: 'opened', ok: false, code: 'E_DB_OPEN_FAILED' });
      return;
    }
    function attempt() {
      try {
        unlock = tryLockDatabase(msg.file);
        if (!unlock) {
          retryOpen = setTimeout(attempt, 50);
          return;
        }
        db = openDatabase({ file: msg.file, key, log, account: { userId: msg.user, deviceId: msg.device ?? '' } });
        if (msg.file !== ':memory:') reader = deps.openReader?.({ file: msg.file, key, user: msg.user, log });
        user = msg.user;
        post({ type: 'opened', ok: true });
      } catch (err) {
        closeDatabase();
        const newer = err instanceof SchemaError && err.kind === 'newer';
        const wrongKey = err instanceof KeyMismatchError;
        const interrupted = err instanceof InterruptedImportError;
        const reason = interrupted ? 'interrupted_import' : newer ? 'newer' : wrongKey ? 'key' : 'error';
        log.warn('db.open_failed', { reason, err });
        post({ type: 'opened', ok: false, code: interrupted ? 'E_DB_IMPORT_INCOMPLETE' : newer ? 'E_DB_NEWER' : wrongKey ? 'E_DB_KEY' : 'E_DB_OPEN_FAILED' });
      }
    }
    attempt();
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
          if (msg.role === 'chat' && db) {
            try { writers.set(msg.portId, db.claimWriter()); }
            catch (err) {
              log.warn('db.writer_claim_failed', { err });
              port.close();
              return;
            }
          }
          const abort = new AbortController();
          const detach = () => {
            writers.delete(msg.portId);
            attached.delete(port);
            abort.abort();
          };
          attached.set(port, { role: msg.role, abort });
          const tracked: ServedPort = {
            post: (m) => port.post(m),
            onMessage: (l) => port.onMessage(l),
            onClose: (l) =>
              port.onClose(() => {
                detach();
                l();
              }),
            close: () => { detach(); port.close(); },
          };
          (msg.role === 'window' ? windowRouter : chatRouter).attach(tracked, msg.portId, msg.peerId, abort.signal);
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

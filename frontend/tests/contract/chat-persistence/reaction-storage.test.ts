// The reaction storage port (schema v4 / v2): the same cases run against SQLite and IndexedDB.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReactionStorage } from '../../../src/chat/application/reaction-storage';
import { createBlobSourceRegistry } from '../../../src/chat/adapters/storage/blob-source-registry';
import { openChatPersistence } from '../../../src/chat/adapters/storage/dal-store';
import { openIndexedDbStore, type IndexedDbStore } from '../../../src/chat/adapters/storage/indexeddb-store';
import { openChatDatabase, type ChatDatabase } from '../../../src/db/adapters/sqlite/database';
import { createLogger } from '../../../src/platform/logger';
import type { ConversationRecord, ReactRecord, StoredMessage } from '../../../src/shared/domain/chat-domain';
import { openDalLink, type DalLink } from '../../helpers/dal-link';
import { batch, msg } from './cases';

interface Harness {
  store: ReactionStorage;
  /** Stores messages and the conv's cursor through the existing append path. */
  append(convId: number, messages: StoredMessage[], cursor: number): Promise<void>;
  /** Saves the conv's cursor state through the existing save path. */
  save(convId: number, cursor: number): Promise<void>;
  reopen(): Promise<void>;
  dispose(): Promise<void>;
}

const log = createLogger([]);

function sqlite(): Harness & { file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reactions-'));
  const file = join(dir, 'chat.db');
  const key = randomBytes(32);
  let db: ChatDatabase = openChatDatabase({ file, key, log });
  const store: ReactionStorage = {
    frame: async (c, s) => db.reactions.frame(c, s),
    setFrame: async (c, s, id, rev) => db.reactions.setFrame(c, s, id, rev),
    eventCursor: async (c) => db.reactions.eventCursor(c),
    advanceEventCursor: async (c, n) => db.reactions.advanceEventCursor(c, n),
    applyFrames: async (c, frames, cursor) => db.reactions.applyFrames(c, frames, cursor),
    upsertConversations: async (rows) => db.reactions.upsertConversations(rows),
    conversations: async () => db.reactions.conversations(),
    upsertReacts: async (rows) => db.reactions.upsertReacts(rows),
    reacts: async () => db.reactions.reacts(),
  };
  return {
    file,
    store,
    async append(convId, messages, cursor) {
      db.appendPage({ convId, messages, meta: { convId, cursor, lastSeq: Math.max(cursor, ...messages.map((m) => m.seq)), readSeq: 0 } });
    },
    async save(convId, cursor) {
      db.saveState({ convs: [{ convId, cursor, lastSeq: cursor, readSeq: 0 }], outbox: [], lastClientId: 0, recentRequests: [] });
    },
    async reopen() {
      db.close();
      db = openChatDatabase({ file, key, log });
    },
    async dispose() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function indexeddb(): Promise<Harness> {
  const idb = new IDBFactory();
  const open = () => openIndexedDbStore({ idb, keyRange: IDBKeyRange, dbName: 'chat-reactions', sources: createBlobSourceRegistry(), log });
  let current: IndexedDbStore = await open();
  const store: ReactionStorage = {
    frame: (c, s) => current.frame(c, s),
    setFrame: (c, s, id, rev) => current.setFrame(c, s, id, rev),
    eventCursor: (c) => current.eventCursor(c),
    advanceEventCursor: (c, n) => current.advanceEventCursor(c, n),
    applyFrames: (c, frames, cursor) => current.applyFrames(c, frames, cursor),
    upsertConversations: (rows) => current.upsertConversations(rows),
    conversations: () => current.conversations(),
    upsertReacts: (rows) => current.upsertReacts(rows),
    reacts: () => current.reacts(),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async save(convId, cursor) {
      const snapshot = await current.load();
      snapshot.convs.set(convId, { cursor, lastSeq: cursor, readSeq: 0, above: new Set() });
      expect(await current.save(snapshot)).toEqual({ ok: true });
    },
    async reopen() {
      current.close();
      current = await open();
    },
    async dispose() {
      current.close();
    },
  };
}

/** The desktop path: the chat process's DAL client over a port to the DB runtime and its SQLite file. */
async function dal(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'chat-reactions-dal-'));
  const key = randomBytes(32);
  let link: DalLink = openDalLink(dir, key);
  let current = await openChatPersistence(link.client, log);
  const reaction = (): ReactionStorage => {
    expect(isReactionStorage(current)).toBe(true);
    return current as unknown as ReactionStorage;
  };
  const store: ReactionStorage = {
    frame: (c, s) => reaction().frame(c, s),
    setFrame: (c, s, id, rev) => reaction().setFrame(c, s, id, rev),
    eventCursor: (c) => reaction().eventCursor(c),
    advanceEventCursor: (c, n) => reaction().advanceEventCursor(c, n),
    applyFrames: (c, frames, cursor) => reaction().applyFrames(c, frames, cursor),
    upsertConversations: (rows) => reaction().upsertConversations(rows),
    conversations: () => reaction().conversations(),
    upsertReacts: (rows) => reaction().upsertReacts(rows),
    reacts: () => reaction().reacts(),
  };
  return {
    store,
    async append(convId, messages, cursor) {
      expect((await current.append(batch(convId, messages, cursor))).ok).toBe(true);
    },
    async save(convId, cursor) {
      const snapshot = await current.load();
      snapshot.convs.set(convId, { cursor, lastSeq: cursor, readSeq: 0, above: new Set() });
      expect(await current.save(snapshot)).toEqual({ ok: true });
    },
    async reopen() {
      await current.flush();
      link.shutdown();
      link = openDalLink(dir, key);
      current = await openChatPersistence(link.client, log);
    },
    async dispose() {
      link.close();
    },
  };
}

function isReactionStorage(x: object): boolean {
  return 'frame' in x && 'setFrame' in x && 'eventCursor' in x && 'advanceEventCursor' in x && 'conversations' in x && 'reacts' in x;
}

const conv = (convId: number, over: Partial<ConversationRecord> = {}): ConversationRecord => ({
  convId,
  kind: 'group',
  title: `Group ${convId}`,
  peerUser: null,
  peerName: null,
  memberCount: 3,
  updatedAt: 1_700_000_000_000 + convId,
  ...over,
});

const react = (reactId: string, over: Partial<ReactRecord> = {}): ReactRecord => ({
  reactId,
  reactKey: `key-${reactId}`,
  renderer: 'lottie',
  staticPath: `reacts/${reactId}.png`,
  animationPath: `reacts/${reactId}.json`,
  sha256: 'a'.repeat(64),
  ...over,
});

const harnesses: Harness[] = [];
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.dispose())); });

describe.each([
  ['sqlite', async () => sqlite()],
  ['indexeddb', indexeddb],
  ['dal', dal],
] as const)('reaction storage: %s', (_name, make) => {
  const setup = async () => {
    const h = await make();
    harnesses.push(h);
    return h;
  };

  it('setFrame applies only a newer revision, clears with null, and survives reopen', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1), msg(1, 2)], 2);
    expect(await h.store.setFrame(1, 1, 'heart', 1)).toBe(true);
    expect(await h.store.setFrame(1, 1, 'laugh', 1)).toBe(false);
    expect(await h.store.frame(1, 1)).toEqual({ frameId: 'heart', frameRev: 1 });
    expect(await h.store.setFrame(1, 1, 'laugh', 3)).toBe(true);
    expect(await h.store.setFrame(1, 1, 'wow', 2)).toBe(false);
    await h.reopen();
    expect(await h.store.frame(1, 1)).toEqual({ frameId: 'laugh', frameRev: 3 });
    expect(await h.store.frame(1, 2)).toEqual({ frameId: null, frameRev: 0 });
    expect(await h.store.setFrame(1, 1, null, 4)).toBe(true);
    expect(await h.store.frame(1, 1)).toEqual({ frameId: null, frameRev: 4 });
  });

  it('setFrame on a message that is not stored changes nothing', async () => {
    const h = await setup();
    expect(await h.store.setFrame(1, 9, 'heart', 1)).toBe(false);
    expect(await h.store.frame(1, 9)).toBeNull();
  });

  it('a frame survives the same message arriving again', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1)], 1);
    await h.store.setFrame(1, 1, 'heart', 2);
    await h.append(1, [msg(1, 1)], 1);
    expect(await h.store.frame(1, 1)).toEqual({ frameId: 'heart', frameRev: 2 });
  });

  it('the event cursor only moves forward and survives reopen', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1)], 1);
    expect(await h.store.eventCursor(1)).toBe(0);
    expect(await h.store.advanceEventCursor(1, 5)).toBe(5);
    expect(await h.store.advanceEventCursor(1, 3)).toBe(5);
    await h.reopen();
    expect(await h.store.eventCursor(1)).toBe(5);
  });

  it('advancing the event cursor of an unknown conversation stores nothing', async () => {
    const h = await setup();
    expect(await h.store.advanceEventCursor(7, 4)).toBe(0);
    expect(await h.store.eventCursor(7)).toBe(0);
  });

  it('the event cursor survives later appends and saves of the message cursor', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1)], 1);
    await h.store.advanceEventCursor(1, 6);
    await h.append(1, [msg(1, 2)], 2);
    await h.save(1, 2);
    await h.reopen();
    expect(await h.store.eventCursor(1)).toBe(6);
  });

  it('applyFrames writes a page of frames and the cursor together: newer revisions only, unstored messages skipped', async () => {
    const h = await setup();
    await h.append(1, [msg(1, 1), msg(1, 2)], 2);
    await h.store.setFrame(1, 2, 'heart', 5);
    expect(await h.store.applyFrames(1, [
      { seq: 1, frameId: 'laugh', frameRev: 2 },
      { seq: 2, frameId: 'wow', frameRev: 4 }, // older than the stored 5: ignored
      { seq: 9, frameId: 'sad', frameRev: 1 }, // not stored: skipped
    ], 50)).toBe(50);
    await h.reopen();
    expect(await h.store.frame(1, 1)).toEqual({ frameId: 'laugh', frameRev: 2 });
    expect(await h.store.frame(1, 2)).toEqual({ frameId: 'heart', frameRev: 5 });
    expect(await h.store.frame(1, 9)).toBeNull();
    expect(await h.store.eventCursor(1)).toBe(50);
    expect(await h.store.applyFrames(1, [], 40)).toBe(50); // the cursor never moves back
  });

  it('conversations upsert by convId and round-trip after reopen', async () => {
    const h = await setup();
    await h.store.upsertConversations([conv(2), conv(1, { kind: 'direct', title: null, peerUser: 'bob', peerName: 'Bob B', memberCount: 2 })]);
    await h.store.upsertConversations([conv(2, { title: 'Renamed', memberCount: 4 })]);
    await h.reopen();
    expect(await h.store.conversations()).toEqual([
      conv(1, { kind: 'direct', title: null, peerUser: 'bob', peerName: 'Bob B', memberCount: 2 }),
      conv(2, { title: 'Renamed', memberCount: 4 }),
    ]);
  });

  it('reacts upsert by reactId and round-trip after reopen', async () => {
    const h = await setup();
    await h.store.upsertReacts([react('r2'), react('r1', { animationPath: null })]);
    await h.store.upsertReacts([react('r2', { sha256: 'b'.repeat(64) })]);
    await h.reopen();
    expect(await h.store.reacts()).toEqual([react('r1', { animationPath: null }), react('r2', { sha256: 'b'.repeat(64) })]);
  });
});

describe('reaction storage: sqlite only', () => {
  it('stores conversation titles and peer names encrypted', async () => {
    const h = sqlite();
    harnesses.push(h);
    await h.store.upsertConversations([conv(1, { title: 'Secret title', peerName: 'Secret name' })]);
    const raw = new DatabaseSync(h.file);
    try {
      const row = raw.prepare('SELECT title_enc, peer_name_enc FROM conversations').get() as { title_enc: Uint8Array; peer_name_enc: Uint8Array };
      expect(Buffer.from(row.title_enc).includes('Secret title')).toBe(false);
      expect(Buffer.from(row.peer_name_enc).includes('Secret name')).toBe(false);
    } finally {
      raw.close();
    }
  });
});

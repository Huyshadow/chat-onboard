import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type AckBatch } from '../../src/chat/adapters/server/protocol';
import { encodeFrame, FrameDecoder, FrameType } from '../../src/chat/adapters/server/frame';
import type { FromChat } from '../../src/chat/adapters/port/port-protocol';
import { openChatPersistence } from '../../src/chat/adapters/storage/dal-store';
import { createChatRuntime } from '../../src/chat/runtime';
import { createLogger } from '../../src/platform/logger';
import { openDalLink } from '../helpers/dal-link';
import { DAL_PORT_ID, fakeDalPort } from '../helpers/fake-dal-port';
import { createPortAsk } from '../helpers/port-ask';

// Real protocol-v6 runtime + encrypted SQLite against the isolated backend E2E stack.
// Invoked by backend's TestDeskFlowLive with DESKFLOW_DIR pointing to this app.
// Missing configuration is a failure, never a silent fixture fallback.
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required; run bash scripts/test-live.sh backend`);
  return value;
}
const CHAT = required('CHAT_CLONE_DIR');
const CS_PORT = Number(required('CHAT_CS_PORT'));
const CORE = required('CHAT_CORE_URL');
const DB = required('CHAT_PSQL_DB');
const REDIS_DB = required('CHAT_REDIS_DB');
if (DB !== 'chat_e2e' || REDIS_DB !== '2' || process.env.COMPOSE_PROJECT_NAME !== 'chat-learning-live') {
  throw new Error('Live lab requires the isolated chat-learning-live project, chat_e2e database and Redis DB 2');
}
const run = Date.now().toString(36);
let devices = 0;
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function sql(query: string): string[] {
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'chat', '-d', DB, '-tAc', query], { cwd: CHAT, encoding: 'utf8' });
  return out.split('\n').filter((l) => l !== '');
}

function redis(...args: string[]): string {
  return execFileSync('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', '-n', REDIS_DB, ...args], { cwd: CHAT, encoding: 'utf8' });
}

function compose(...args: string[]): void {
  execFileSync('docker', ['compose', ...args], { cwd: CHAT, stdio: 'ignore' });
}

/** A SEND straight to a core, as another device of alice (what zcli would send through its CS). */
async function aliceSends(convId: number, body: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await fetch(`${CORE}/send`, {
    method: 'POST',
    headers: { 'X-Chat-User': 'alice', 'X-Chat-Device': 'lab-peer', 'content-type': 'application/json' },
    body: JSON.stringify({ conv_id: convId, client_msg_id: randomUUID(), body, ...extra }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { seq: number }).seq;
}

async function waitFor<T>(what: string, fn: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

type Msg = { convId: number; seq: number | null; sender: string; body: string; attachment: unknown };
type LiveProfile = { device: string; dir: string; key: Buffer<ArrayBuffer> };

/** Boots a real runtime and SQLite connection; a supplied profile reopens the same device. */
async function boot(user = 'bob', existing?: LiveProfile) {
  const profile = existing ?? {
    device: `lab-live-${run}-${++devices}`,
    dir: await fsp.mkdtemp(path.join(os.tmpdir(), 'df-zl-live-')),
    key: randomBytes(32),
  };
  const { device, dir, key } = profile;
  if (!existing) cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  const posts: FromChat[] = [];
  const lines: Record<string, unknown>[] = [];
  const log = createLogger([(l) => lines.push(JSON.parse(l) as Record<string, unknown>)]);
  const link = openDalLink(dir, key);
  // The worker asks main for each token. This stack runs without CHAT_AUTH_SECRET, so any well-formed one is accepted.
  const post = (m: FromChat) => {
    posts.push(m);
    if (m.type === 'tokenRequest') queueMicrotask(() => runtime.handle({ type: 'token', id: m.id, token: 'lab-token' }));
  };
  const runtime = createChatRuntime({ post, log, openStore: (_dal, sources) => openChatPersistence(link.client, log, sources) });
  runtime.handle({ type: 'dalPort', portId: DAL_PORT_ID }, [fakeDalPort().end]);
  runtime.handle({ type: 'start', identity: { user, device, servers: [{ host: '127.0.0.1', port: CS_PORT }] } });
  const ask = createPortAsk(runtime, posts, randomUUID());
  let n = 0;
  const request = async (op: Record<string, unknown>) => {
    const requestId = `r${++n}`;
    ask(requestId, op);
    const reply = await waitFor('reply', () => posts.find((p) => p.type === 'reply' && p.requestId === requestId) as Extract<FromChat, { type: 'reply' }> | undefined);
    return reply;
  };
  const statuses = () => posts.filter((p) => p.type === 'status').map((p) => (p as { state: string }).state);
  let stopped = false;
  // The lab is the Page (v1/2): it mints client_msg_id, above the ENGINE_READY `last` and never backwards.
  let last = 0;
  const nextId = () => {
    const ready = posts.filter((p) => p.type === 'engineReady').at(-1) as { last: number; serverOffset: number } | undefined;
    last = Math.max(Date.now() + (ready?.serverOffset ?? 0), last + 1, (ready?.last ?? 0) + 1);
    return String(last);
  };
  const b = {
    device,
    profile,
    lines,
    statuses,
    online: () => waitFor('online', () => statuses().includes('online'), 30_000),
    send: async (convId: number, body: string, clientMsgId = nextId()) => {
      const reply = await request({ op: 'send', convId, body, clientMsgId, ts: Number(clientMsgId) });
      expect(reply.ok).toBe(true);
      return (reply.data as { clientMsgId: string }).clientMsgId;
    },
    attach: async (convId: number, file: { path: string; name: string; size: number; mime: string }) => {
      const id = nextId();
      const reply = await request({ op: 'attach', convId, body: '', clientMsgId: id, ts: Number(id), file });
      expect(reply.ok).toBe(true);
      return (reply.data as { clientMsgId: string }).clientMsgId;
    },
    stage: (id: string, stage: string) => lines.find((l) => l.event === 'chat.send_stage' && l.stage === stage && l.clientMsgId === id),
    messages: async (convId: number): Promise<Msg[]> => link.databases[0]!.messages(user, { convId, limit: 200 }).messages,
    stop: async () => {
      if (stopped) return;
      runtime.handle({ type: 'stop' });
      await waitFor('stopped', () => posts.find((p) => p.type === 'stopped'));
      link.shutdown();
      stopped = true;
    },
  };
  cleanups.push(b.stop);
  return b;
}

/** A conversation only this run uses, with alice and bob as members. */
function freshConv(): number {
  const conv = 100_000 + Math.floor(Math.random() * 900_000_000);
  sql(`insert into conv_members values (${conv},'alice'),(${conv},'bob') on conflict do nothing`);
  cleanups.push(() => { sql(`delete from conv_members where conv_id = ${conv}; delete from observation_events where conv_id = ${conv}; delete from messages where conv_id = ${conv}`); });
  return conv;
}

it('v1 session: HELLO, send → ACK, and a DELIVER from another device', async () => {
  const bob = await boot();
  await bob.online();
  const conv = freshConv();
  const seq = await aliceSends(conv, 'live: hi bob');
  const got = await until('the DELIVER', async () => (await bob.messages(conv)).find((m) => m.seq === seq));
  expect(got.body).toBe('live: hi bob');
  const id = await bob.send(conv, 'live: hi alice');
  await waitFor(`ACK of ${id}`, () => bob.stage(id, 'acked'));
  expect(sql(`select body from messages where client_msg_id = '${id}'`)).toEqual(['live: hi alice']);
});

// Catches a lost request-key mapping or removing the backend's durable retry dedupe.
it('reuses a request key after ACK without inserting or delivering a second message', async () => {
  const conv = freshConv();
  const bob = await boot();
  await bob.online();
  const key = randomUUID();
  const id = await bob.send(conv, 'one accepted message', key);
  await waitFor('first ACK', () => bob.stage(id, 'acked'));
  expect(await bob.send(conv, 'one accepted message', key)).toBe(id);
  expect(sql(`select count(*) from messages where conv_id = ${conv}`)).toEqual(['1']);
  await until('one local accepted message', async () => {
    const messages = await bob.messages(conv);
    return messages.length === 1 ? messages : undefined;
  });
});

// Losing the SQLite recent-request mapping would mint a new client id and insert a duplicate
// after restart, even though the backend correctly dedupes resends of the original client id.
it('reopens encrypted SQLite with the same device and request key, then catches up missed history once', async () => {
  const conv = freshConv();
  const bob = await boot();
  await bob.online();
  const key = randomUUID();
  const id = await bob.send(conv, 'accepted before restart', key);
  await waitFor('ACK before restart', () => bob.stage(id, 'acked'));
  await bob.stop();
  // Inspect a fresh SQLite connection while the chat runtime is stopped: backend SYNC
  // cannot recreate this row and accidentally hide a missing local commit.
  const persisted = openDalLink(bob.profile.dir, bob.profile.key);
  try {
    expect(persisted.databases[0]!.messages('bob', { convId: conv, limit: 200 }).messages.map((m) => m.body)).toEqual(['accepted before restart']);
  } finally {
    persisted.shutdown();
  }
  await aliceSends(conv, 'sent while bob was stopped');

  const reopened = await boot('bob', bob.profile);
  await reopened.online();
  expect(await reopened.send(conv, 'accepted before restart', key)).toBe(id);
  const messages = await until('persisted and missed messages after restart', async () => {
    const rows = await reopened.messages(conv);
    return rows.length === 2 ? rows : undefined;
  });
  expect(messages.map((m) => m.body)).toEqual(['accepted before restart', 'sent while bob was stopped']);
  expect(messages.map((m) => m.seq)).toEqual([1, 2]);
  expect(sql(`select count(*) from messages where conv_id = ${conv}`)).toEqual(['2']);
});

// A forbidden SEND must retain its request ref, so the client fails that message instead
// of retrying forever or confusing it with a failed catch-up request.
it('fails a forbidden SEND without writing it or preventing an allowed conversation from sending', async () => {
  const denied = freshConv();
  const allowed = freshConv();
  sql(`delete from conv_members where conv_id = ${denied} and user_id = 'bob'`);
  const bob = await boot();
  await bob.online();
  const rejected = await bob.send(denied, 'not a member');
  await waitFor('final forbidden failure', () => bob.stage(rejected, 'failed'));
  expect(bob.stage(rejected, 'failed')).toMatchObject({ code: 'forbidden', convId: denied });
  expect(bob.stage(rejected, 'acked')).toBeUndefined();
  expect(sql(`select count(*) from messages where conv_id = ${denied}`)).toEqual(['0']);
  const accepted = await bob.send(allowed, 'still connected');
  await waitFor('allowed conversation ACK', () => bob.stage(accepted, 'acked'));
  expect(sql(`select body from messages where client_msg_id = '${accepted}'`)).toEqual(['still connected']);
});

// A final ref-less SYNC ERROR must identify its conversation and remove only that pending
// catch-up. Retrying it forever keeps every allowed conversation stuck in "syncing".
it('skips a forbidden stale inbox entry while syncing allowed history without exposing removed-member messages', async () => {
  const denied = freshConv();
  const allowed = freshConv();
  sql(`delete from conv_members where conv_id = ${denied} and user_id = 'bob'`);
  await aliceSends(denied, 'history bob must not receive');
  await aliceSends(allowed, 'history bob may receive');
  redis('ZADD', 'inbox:{bob}', String(Date.now()), String(denied));
  redis('HSET', 'inbox_last:{bob}', String(denied), '1');
  const bob = await boot();
  await bob.online();
  expect(await bob.messages(denied)).toEqual([]);
  const message = await until('allowed catch-up after forbidden SYNC', async () => (await bob.messages(allowed)).find((m) => m.seq === 1));
  expect(message.body).toBe('history bob may receive');
});

// Catches broken length-prefix byte accounting, Go/TS framing incompatibility, or lost
// boundaries when multiple frames are queued in one socket write. No TCP server is faked.
it('accepts split UTF-8 frame writes and coalesced SEND_BATCH frames over a real TCP socket, dedupes a resend, and fans out once', async () => {
  const conv = freshConv();
  const bob = await boot();
  await bob.online();
  const socket = net.connect({ host: '127.0.0.1', port: CS_PORT });
  socket.setNoDelay(true);
  cleanups.push(() => { socket.destroy(); });
  const decoder = new FrameDecoder();
  const received: { type: number; payload: unknown }[] = [];
  let failure: Error | undefined;
  socket.on('error', (err) => { failure = err; });
  socket.on('data', (bytes) => {
    try { received.push(...decoder.push(bytes)); } catch (err) { failure = err as Error; }
  });
  const hello = encodeFrame(FrameType.Hello, { v: PROTOCOL_VERSION, user: 'alice', device: `raw-${run}`, pts: 0 });
  socket.write(hello);
  await waitFor('raw HELLO_OK', () => {
    if (failure) throw failure;
    return received.some((f) => f.type === FrameType.HelloOK);
  });
  const bodies = ['Xin chào Bob 👋 你好', 'one coalesced message', 'another coalesced message'];
  const ids = bodies.map(() => randomUUID());
  const frames = bodies.map((body, i) => encodeFrame(FrameType.SendBatch, { conv_id: conv, items: [{ client_msg_id: ids[i], body }] }));
  // Deliberately split both the header and multi-byte UTF-8 payload across writes.
  for (const byte of frames[0]!) {
    socket.write(Buffer.from([byte]));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  socket.write(Buffer.concat([frames[1]!, frames[2]!]));
  await waitFor('three raw ACKs', () => {
    if (failure) throw failure;
    return received.filter((f) => f.type === FrameType.AckBatch).length === 3;
  });
  const acks = received.filter((f) => f.type === FrameType.AckBatch).flatMap((f) => (f.payload as AckBatch).items ?? []);
  expect(acks.map((a) => a.server_id)).toEqual([1, 2, 3]);
  socket.write(frames[0]!);
  await waitFor('duplicate ACK', () => received.filter((f) => f.type === FrameType.AckBatch).length === 4);
  const duplicate = (received.filter((f) => f.type === FrameType.AckBatch)[3]!.payload as AckBatch).items?.[0];
  expect(duplicate).toMatchObject({ status: 'dup', server_id: 1, server_msg_id: acks[0]!.server_msg_id });
  const delivered = await until('three local recipient rows', async () => {
    const messages = await bob.messages(conv);
    return messages.length === 3 ? messages : undefined;
  });
  expect(delivered.map((m) => m.body)).toEqual(bodies);
  expect(delivered.map((m) => m.seq)).toEqual([1, 2, 3]);
  expect(sql(`select count(*) from messages where conv_id = ${conv}`)).toEqual(['3']);
  expect(received.filter((f) => f.type === FrameType.Error)).toEqual([]);
});

it('catches up over SYNC pages cut by bytes (200 messages of 4000 quotes) without dropping the socket', async () => {
  const conv = freshConv();
  sql(`insert into messages (conv_id, server_id, server_msg_id, sender_user, sender_device, client_msg_id, body, epoch)
       select ${conv}, g, gen_random_uuid(), 'alice', 'phone', 'live-q-${conv}-' || g, repeat('"', 4000), 0 from generate_series(1, 200) g`);
  redis('ZADD', 'inbox:{bob}', String(Date.now()), String(conv));
  redis('HSET', 'inbox_last:{bob}', String(conv), '200');
  const bob = await boot();
  await bob.online();
  const msgs = await bob.messages(conv);
  expect(msgs.length).toBe(200);
  expect(msgs.every((m) => m.body === '"'.repeat(4000))).toBe(true);
  // A frame over the 1 MiB cap used to close the socket and loop: the device never got past "syncing".
  // The runtime starts 'offline'; what must not happen is going back to it once connected.
  const states = bob.statuses();
  expect(states.slice(states.findIndex((s) => s !== 'offline')).filter((s) => s === 'offline')).toEqual([]);
  expect(bob.lines.filter((l) => l.event === 'chat.protocol_error')).toEqual([]);
});

it('a recall reaches a v1 device as text, and a device that syncs later never sees the original', async () => {
  const conv = freshConv();
  const bob = await boot();
  await bob.online();
  const seq = await aliceSends(conv, 'live: secret');
  await until('the original', async () => (await bob.messages(conv)).find((m) => m.seq === seq));
  const recallSeq = await aliceSends(conv, '', { kind: 'recall', ref_seq: seq });
  const event = await until('the recall', async () => (await bob.messages(conv)).find((m) => m.seq === recallSeq));
  expect(event.body).toBe(`(message #${seq} recalled)`);
  redis('ZADD', 'inbox:{bob}', String(Date.now()), String(conv));
  const later = await boot();
  await later.online();
  const synced = await later.messages(conv);
  expect(synced.find((m) => m.seq === seq)?.body).toBe('(message recalled)');
  expect(synced.some((m) => m.body.includes('secret'))).toBe(false);
});

it('a failed SYNC (ref-less ERROR, now with conv_id) restarts the catch-up instead of stalling it', async () => {
  const conv = freshConv();
  await aliceSends(conv, 'live: before the outage');
  compose('pause', 'postgres');
  let paused = true;
  try {
    const bob = await boot();
    // INBOX works (Redis); every SYNC fails while Postgres is paused.
    await new Promise((r) => setTimeout(r, 6_000));
    expect(bob.statuses().includes('online')).toBe(false);
    compose('unpause', 'postgres');
    paused = false;
    await bob.online();
    const msgs = await bob.messages(conv);
    expect(msgs.map((m) => m.body)).toContain('live: before the outage');
  } finally {
    if (paused) compose('unpause', 'postgres');
  }
}, 120_000);

it('the rate limit reaches a v1 device as "retry": a fast burst all commits, nothing fails', async () => {
  // DeskFlow sends one message per conversation at a time, waiting for its ACK, so one
  // conversation stays under 20/s. The limit is per device: four conversations at once exceed it.
  const convs = [freshConv(), freshConv(), freshConv(), freshConv()];
  const bob = await boot();
  await bob.online();
  const ids = (await Promise.all(convs.map(async (conv) => {
    const sent: string[] = [];
    for (let i = 0; i < 30; i++) sent.push(await bob.send(conv, `live: burst ${i}`));
    return sent;
  }))).flat();
  await waitFor('every ACK', () => ids.every((id) => bob.stage(id, 'acked')), 90_000);
  expect(ids.filter((id) => bob.stage(id, 'failed'))).toEqual([]);
  const retried = bob.lines.filter((l) => l.event === 'chat.send_stage' && l.stage === 'retry');
  expect(retried.length).toBeGreaterThan(0);
  expect(retried.every((l) => l.code === 'retry')).toBe(true);
  for (const conv of convs) expect(sql(`select count(*) from messages where conv_id = ${conv} and sender_user = 'bob'`)).toEqual(['30']);
}, 120_000);

it('a file uploads to the media service HELLO_OK announced, and the SEND carries only its reference', async () => {
  const conv = freshConv();
  const bob = await boot();
  await bob.online();
  const fileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cl-zl-file-'));
  cleanups.push(() => fsp.rm(fileDir, { recursive: true, force: true }));
  const file = path.join(fileDir, 'live.bin');
  const bytes = Buffer.alloc(700_000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
  await fsp.writeFile(file, bytes);
  const id = await bob.attach(conv, { path: file, name: 'live.bin', size: bytes.length, mime: 'application/octet-stream' });
  await waitFor(`ACK of ${id}`, () => bob.stage(id, 'acked'), 60_000);
  const [att] = sql(`select attachment->>'size' || '|' || (attachment->>'name') from messages where client_msg_id = '${id}'`);
  expect(att).toBe(`${bytes.length}|live.bin`);
}, 90_000);

import { listen } from '../../helpers/listen';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { planChunks } from '../../../src/chat/adapters/media/chunks';
import { createBrowserMediaClient, createMediaClient, MediaError } from '../../../src/chat/adapters/media/media-api';
import { uploadFile } from '../../../src/chat/adapters/media/uploader';
import { fakeZlM3 } from '../../helpers/fake-zl-m3';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CHUNK = 1024;

let open: http.Server[] = [];
afterEach(async () => {
  for (const s of open) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  open = [];
});

async function setup(opts: { user?: string; timeoutMs?: number } = {}) {
  const fake = fakeZlM3(CHUNK);
  const tcp = process.env.DESKFLOW_TEST_TRANSPORT === 'tcp';
  if (tcp) {
    await listen(fake.server);
    open.push(fake.server);
  }
  const base = tcp ? `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}` : 'http://127.0.0.1';
  const clientFetch = tcp ? undefined : fake.fetch;
  const client = createMediaClient({ base, user: opts.user ?? 'bob', device: 'pc', timeoutMs: opts.timeoutMs, fetch: clientFetch });
  return { ...fake, base, client, clientFetch };
}

function file(size: number) {
  const bytes = randomBytes(size);
  const meta = { size, sha256: sha(bytes), mime: 'image/png', name: 'cat.png' };
  const read = async (range: { start: number; end: number }) => {
    const b = bytes.subarray(range.start, range.end);
    return { bytes: Buffer.from(b), sha256: sha(b) };
  };
  return { bytes, meta, read };
}

const noDelay = async () => undefined;

describe('media client against a fake ZL-M3', () => {
  it('uploads a file end to end, sending identity on every request, then reads a range back', async () => {
    const t = await setup();
    const f = file(CHUNK * 3 + 17);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    expect(t.uploads.get(mediaId)!.data).toEqual(f.bytes);
    expect(t.seen.every((r) => r.headers['x-chat-user'] === 'bob' && r.headers['x-chat-device'] === 'pc')).toBe(true);
    expect(await t.client.getRange(mediaId, CHUNK - 5, CHUNK + 5)).toEqual(new Uint8Array(f.bytes.subarray(CHUNK - 5, CHUNK + 5)));
  });

  it('sends the device token as a Bearer on every request when it has one (a media service holding CHAT_AUTH_SECRET ignores X-Chat-User)', async () => {
    const fake = fakeZlM3(CHUNK);
    let asked = 0;
    const client = createMediaClient({ base: 'http://127.0.0.1', user: 'bob', device: 'pc', fetch: fake.fetch, token: async () => `tok-${++asked}` });
    const f = file(CHUNK * 2 + 3);
    const { mediaId } = await uploadFile({ file: f.meta, api: client, read: f.read, delay: noDelay });
    await client.getRange(mediaId, 0, 4);
    expect(fake.seen.length).toBeGreaterThan(0);
    // Asked per request, so a token the keeper rotated mid-upload is the one sent next.
    expect(fake.seen.map((r) => r.headers.authorization)).toEqual(fake.seen.map((_, i) => `Bearer tok-${i + 1}`));
    expect(fake.seen.every((r) => r.headers['x-chat-user'] === 'bob')).toBe(true);
  });

  it('fails as session_ended without calling the service when no token can be had', async () => {
    const fake = fakeZlM3(CHUNK);
    const client = createMediaClient({ base: 'http://127.0.0.1', user: 'bob', device: 'pc', fetch: fake.fetch, token: async () => { throw new Error('auth session_ended'); } });
    await expect(client.start(file(10).meta)).rejects.toMatchObject({ kind: 'session_ended' });
    expect(fake.seen).toHaveLength(0);
  });

  it('resumes an interrupted upload from the server bitmap', async () => {
    const t = await setup();
    const f = file(CHUNK * 4);
    const { mediaId } = await t.client.start(f.meta);
    for (const i of [0, 2]) {
      const c = await f.read(planChunks(f.meta.size, CHUNK)[i]!);
      await t.client.putChunk(mediaId, i, c.bytes, c.sha256);
    }
    t.seen.length = 0;
    await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    expect(t.seen.filter((r) => r.method === 'PUT').map((r) => r.url.split('/').at(-1)).sort()).toEqual(['1', '3']);
  });

  it('sends a lost chunk again when complete answers 409', async () => {
    const t = await setup();
    t.faults.loseChunkAtComplete = 1;
    const f = file(CHUNK * 3);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    expect(t.uploads.get(mediaId)!.data).toEqual(f.bytes);
  });

  it('sends everything again when the whole-file hash fails (422 at complete)', async () => {
    const t = await setup();
    t.faults.corruptAtComplete = true;
    const f = file(CHUNK * 2);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    expect(t.uploads.get(mediaId)!.data).toEqual(f.bytes);
    expect(t.seen.filter((r) => r.method === 'PUT')).toHaveLength(4);
  });

  it('resends a chunk the server refused as corrupt (422 on PUT)', async () => {
    const t = await setup();
    const f = file(CHUNK * 2);
    let corrupt = true;
    const read = async (range: { start: number; end: number }) => {
      const r = await f.read(range);
      if (range.start === 0 && corrupt) {
        corrupt = false;
        return { bytes: r.bytes, sha256: '0'.repeat(64) };
      }
      return r;
    };
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read, delay: noDelay });
    expect(t.uploads.get(mediaId)!.data).toEqual(f.bytes);
  });

  it("does not retry a chunk the server says isn't ours (404)", async () => {
    const t = await setup();
    const f = file(CHUNK * 2);
    t.faults.status.set('PUT /media/:id/chunks/0', 404);
    const err = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MediaError);
    expect(err).toMatchObject({ kind: 'not_found', status: 404 });
    expect(t.seen.filter((r) => r.url.endsWith('/chunks/0'))).toHaveLength(1);
  });

  it.each([
    [400, 'bad_request', false],
    [404, 'not_found', false],
    [409, 'conflict', false],
    [413, 'too_large', false],
    [422, 'rejected', true],
    [503, 'unavailable', true],
    [500, 'unavailable', true],
  ] as const)('maps %i on start to %s', async (status, kind, retryable) => {
    const t = await setup();
    t.faults.status.set('POST /media', status);
    const err = (await t.client.start(file(10).meta).catch((e: unknown) => e)) as MediaError;
    expect(err).toBeInstanceOf(MediaError);
    expect({ kind: err.kind, status: err.status, retryable: err.retryable }).toEqual({ kind, status, retryable });
  });

  it("treats another user's file as not found, never forbidden", async () => {
    const t = await setup();
    const f = file(CHUNK);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    const carol = createMediaClient({ base: t.base, user: 'carol', device: 'pc', fetch: t.clientFetch });
    await expect(carol.status(mediaId)).rejects.toMatchObject({ kind: 'not_found' });
    await expect(carol.getRange(mediaId, 0, 10)).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('times out a request the server never answers', async () => {
    const t = await setup({ timeoutMs: 50 });
    t.faults.hang = true;
    await expect(t.client.status(randomUUID())).rejects.toMatchObject({ kind: 'unavailable', status: null });
  });

  it('refuses to follow a redirect (it would carry the identity headers elsewhere)', async () => {
    const t = await setup();
    t.faults.redirect = true;
    await expect(t.client.start(file(10).meta)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(t.seen).toHaveLength(1);
  });

  it('refuses an oversized JSON answer instead of buffering it', async () => {
    const t = await setup();
    t.faults.hugeJson = true;
    await expect(t.client.start(file(10).meta)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('refuses a 200 whole-file answer to a range request', async () => {
    const t = await setup();
    const f = file(CHUNK);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    t.faults.ignoreRange = true;
    await expect(t.client.getRange(mediaId, 0, 10)).rejects.toMatchObject({ kind: 'unavailable', status: 200 });
  });

  it('maps a range past the end to 416, and an unfinished file to 409', async () => {
    const t = await setup();
    const f = file(CHUNK);
    const { mediaId } = await uploadFile({ file: f.meta, api: t.client, read: f.read, delay: noDelay });
    await expect(t.client.getRange(mediaId, CHUNK + 1, CHUNK + 10)).rejects.toMatchObject({ kind: 'range', status: 416 });
    const g = file(CHUNK * 2);
    const { mediaId: partial } = await t.client.start(g.meta);
    await expect(t.client.getRange(partial, 0, 10)).rejects.toMatchObject({ kind: 'conflict', status: 409 });
  });

  it('never puts a malformed id into a path', async () => {
    const t = await setup();
    await expect(t.client.status('../../etc')).rejects.toMatchObject({ kind: 'bad_request', status: null });
    await expect(t.client.getRange('x/../y', 0, 1)).rejects.toMatchObject({ kind: 'bad_request' });
    expect(t.seen).toHaveLength(0);
  });
});

describe('browser media client', () => {
  const ID = randomUUID();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('sends no identity headers', async () => {
    const t = await setup();
    const client = createBrowserMediaClient({ base: t.base, fetch: t.clientFetch });
    // The fake wants identity and answers 400 without it; what matters is what was sent.
    await client.start(file(10).meta).catch(() => undefined);
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]!.headers['x-chat-user']).toBeUndefined();
    expect(t.seen[0]!.headers['x-chat-device']).toBeUndefined();
  });

  it('puts every path under its base', async () => {
    const urls: string[] = [];
    const stub = (async (url: string) => {
      urls.push(url);
      return json({ stored: '', size: 1, complete: false });
    }) as unknown as typeof fetch;
    await createBrowserMediaClient({ base: '/api', fetch: stub }).status(ID);
    expect(urls).toEqual([`/api/media/${ID}/status`]);
  });

  it('reads JSON and ranges without Buffer', async () => {
    // Built before Buffer goes away: undici's own Response constructor uses it.
    const created = json({ media_id: ID, chunk_size: 1024 });
    const ranged = new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: { 'Content-Range': 'bytes 2-5/10' } });
    const stub = (async (_url: string, init: RequestInit) => (init.method === 'POST' ? created : ranged)) as unknown as typeof fetch;
    const client = createMediaClient({ base: 'http://x', user: 'bob', device: 'pc', fetch: stub });
    const real = globalThis.Buffer;
    globalThis.Buffer = undefined as unknown as typeof Buffer;
    try {
      expect(await client.start(file(10).meta)).toEqual({ mediaId: ID, chunkSize: 1024 });
      const bytes = await client.getRange(ID, 2, 6);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes).toHaveLength(4);
    } finally {
      globalThis.Buffer = real;
    }
  });

  it('treats 401 as session_ended and not retryable', async () => {
    const stub = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    const err = (await createBrowserMediaClient({ base: '/api', fetch: stub }).status(ID).catch((e: unknown) => e)) as MediaError;
    expect(err).toBeInstanceOf(MediaError);
    expect({ kind: err.kind, status: err.status, retryable: err.retryable }).toEqual({ kind: 'session_ended', status: 401, retryable: false });
  });
});
